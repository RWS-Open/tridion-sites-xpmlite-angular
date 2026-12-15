import { inject, Injectable, signal } from "@angular/core";
import { catchError, finalize, forkJoin, map, Observable, of, shareReplay, Subject, switchMap, takeUntil, tap, throwError } from "rxjs";
import { FolderItem } from "../tridion-bar/page-creation/page-details/page-details.model";
import { StructureGroup } from "../tridion-bar/page-creation/page-types/page-types.model";
import { OrganizationalItemData } from "../tridion-bar/page-info/item-selector/item-selector.model";
import { CheckInPayload } from "../tridion-bar/page-info/page-info.model";
import { StringUtils } from "../utils/StringUtils";
import { XpmApiService } from "./headless-xpm-api.service";
import { FormPageData } from "./headless-xpm-common.model";
import { ComponentData } from "./headless-xpm-inline-editor.model";
import { NotificationService } from "./headless-xpm-notification.service";
import { Appdata, ComponentPresentationItem, ItemActionResponse, MappedPageType, PageDataResponse, PageStructure, PageTypeRawItem, SiteEditComponentConfig, TridionItemReference } from "./headless-xpm-page-creation.model";
import { XpmPageInfoService } from "./headless-xpm-page-info.service";
import { PageData } from "./headless-xpm-page.model";

@Injectable({
    providedIn: 'root'
})
export class HeadlessXpmPageCreationService {

    private readonly apiService = inject(XpmApiService)
    private readonly xpmPageInfoService = inject(XpmPageInfoService)
    private readonly notificationService = inject(NotificationService)

    private readonly _structureGroup = signal<StructureGroup[]>([])
    private readonly _createdPageId = signal<string | null>(null)
    private readonly _isPageTypesLoading = signal<boolean>(false)
    private readonly _showPageCreationModal = signal<boolean>(false)
    private readonly _pageTypes = signal<MappedPageType[]>([])
    private readonly _defaultPageStructure = signal<PageStructure | null>(null)
    private readonly _selectedPageType = signal<MappedPageType | null>(null)
    private readonly _formPageData = signal<FormPageData | null>(null)
    private readonly _selectedPage = signal<PageData | null>(null)
    private readonly _isPageInfoLoading = signal<boolean>(false)
    private readonly _pageInfoError = signal<string | null>(null)
    private readonly clonableFolderConfigs = signal<SiteEditComponentConfig[]>([]);

    readonly structureGroup = this._structureGroup.asReadonly()
    readonly isPageTypesLoading = this._isPageTypesLoading.asReadonly();
    readonly showPageCreationModal = this._showPageCreationModal.asReadonly();
    readonly pageTypes = this._pageTypes.asReadonly();
    readonly selectedPageType = this._selectedPageType.asReadonly();
    readonly defaultPageStructure = this._defaultPageStructure.asReadonly();
    readonly formPageData = this._formPageData.asReadonly();
    readonly selectedPage = this._selectedPage.asReadonly();
    readonly createdPageId = this._createdPageId.asReadonly();
    readonly isPageInfoLoading = this._isPageInfoLoading.asReadonly();
    readonly pageInfoError = this._pageInfoError.asReadonly();

    private destroy$ = new Subject<void>();

    /** Clones of linked components made during the current page creation, keyed by source component id. */
    private readonly clonedLinkCache = new Map<string, Observable<TridionItemReference>>();

    togglePageCreationModal() {
        this._showPageCreationModal.set(!this.showPageCreationModal())
    }

    getPageTypes(): void {
        // Get Page Id
        const pageId = this.xpmPageInfoService.getPageId();
        if (!pageId) return;
        this._isPageTypesLoading.set(true)

        const escapedPageId = StringUtils.sanitizeIdentifier(pageId as string)
        const baseUrl = (id: string) => `/items/${StringUtils.sanitizeIdentifier(id)}/items?useDynamicVersion=true`;

        // Implementation for fetching page types
        this.apiService.getItems<PageData>(`/items/${escapedPageId}?useDynamicVersion=true`).pipe(
            // Get Organizational Item
            switchMap((response: PageData) => {
                //console.log(response)
                const organizationalItemId = StringUtils.sanitizeIdentifier(response.BluePrintInfo.OwningRepository.IdRef)
                return this.apiService.getItems<OrganizationalItemData[]>(baseUrl(organizationalItemId))
            }),
            // Get Home Structure Group
            switchMap((structureGroups: OrganizationalItemData[]) => {
                const homeStructuregroup = structureGroups.find(item => item.$type === "StructureGroup" && item.Title === 'Home')

                if (!homeStructuregroup) {
                    return throwError(() => new Error("Structure Group 'Home' not found."));
                }

                return this.apiService.getItems<OrganizationalItemData[]>(baseUrl(homeStructuregroup.Id));
            }),
            // Get Page Types
            switchMap((homeStructureGroupResponse: OrganizationalItemData[]) => {
                const pageTypesStructureGroupId = homeStructureGroupResponse.find(item => item.Title === "_Page Types")
                return this.apiService.getItems<PageTypeRawItem[]>(baseUrl(pageTypesStructureGroupId?.Id as string))
            }),
            map((pageTypes: PageTypeRawItem[]): MappedPageType[] =>
                pageTypes.map((template) => ({
                    pageId: template.Id,
                    pageTitle: template.Title,
                    pageSchema: {
                        schemaId: template.RegionSchema.IdRef,
                        schemaTitle: template.RegionSchema.Title ?? '',
                    },
                    pageTemplate: {
                        templateId: template.PageTemplate.IdRef,
                        templateTitle: template.PageTemplate.Title ?? '',
                    },
                    publicationId: template.BluePrintInfo.OwningRepository?.IdRef ?? '',
                }))
            ),
            finalize(() => this._isPageTypesLoading.set(false)),
            takeUntil(this.destroy$)
        ).subscribe({
            next: (mappedPageTypes: MappedPageType[]) => {
                this._pageTypes.set(mappedPageTypes);
            },
            error: (err) => {
                console.log("Failed to fetch page types", err);
                const errorMessage =
                    (err as { error?: { Message?: string } })?.error?.Message ||
                    (err as Error)?.message ||
                    'Unknown error';
                this.notificationService.error("Error", `Failed to load page types:${err?.error?.Message}`)
            },
            complete: () => {
                this._isPageTypesLoading.set(false)
            },
        })
    }

    setSelectedPageType(pagetype: MappedPageType) {
        this._selectedPageType.set(pagetype)
    }

    updateSelectedPageData(): Observable<PageStructure> {
        const pageId = this.selectedPageType()?.pageId;
        if (!pageId) {
            return throwError(() => new Error("No page type selected."));
        }

        this._isPageInfoLoading.set(true);
        this._pageInfoError.set(null);
        this.clonedLinkCache.clear();

        const sanitizedId = StringUtils.sanitizeIdentifier(pageId);

        return this.apiService.getItems<PageDataResponse>(`/items/${sanitizedId}?useDynamicVersion=true`).pipe(
            switchMap((pageResponse: PageDataResponse) => {
                const copyRequests: Observable<ItemActionResponse | null>[] = pageResponse.Regions.flatMap(region =>
                    region.ComponentPresentations.map((item: ComponentPresentationItem) => this.processComponentCopyWorkflow(item))
                );

                if (copyRequests.length === 0) {
                    return of(pageResponse);
                }

                return forkJoin(copyRequests).pipe(map(() => pageResponse));
            }),
            map((updatedPageResponse: PageDataResponse) => {
                const pageStructure = { ...this.defaultPageStructure() };
                pageStructure["Regions"] = updatedPageResponse.Regions;
                this._defaultPageStructure.set(pageStructure);
                return pageStructure;
            }),
            tap({
                next: (pageStructure) => {
                    this._isPageInfoLoading.set(false);
                    this._pageInfoError.set(null);
                },
                error: (err) => {
                    console.error("Error in page data update:", err);
                    this._isPageInfoLoading.set(false);
                    this._pageInfoError.set(err?.error?.Message || "Failed to update page structure.");
                    this.notificationService.error("Error", err?.error?.Message || "Failed to update page.")
                }
            })
        );
    }

    /**
     * Fetches the SiteEdit app data of the given item (the page type), keeps only the
     * components with Clone=true and a TargetLocation, and stores them in state.
     */
    getFolderLocation(itemId: string): Observable<SiteEditComponentConfig[]> {
        const sanitizedId = StringUtils.sanitizeIdentifier(itemId);
        return this.apiService.getItems<Appdata[]>(`/appData/${sanitizedId}?applicationId=SiteEdit`).pipe(
            map((appdata: Appdata[]) => {
                if (!appdata?.length || !appdata[0]?.Data?.$value) {
                    return [];
                }
                const base64Value = appdata[0].Data.$value;
                const bytes = Uint8Array.from(atob(base64Value), (char) => char.charCodeAt(0));
                const xmlData = new TextDecoder().decode(bytes);

                return this.parseXmlAppData(xmlData).filter(
                    (cfg) => cfg.clone && Boolean(cfg.targetLocationHref)
                );
            }),
            catchError(() => of([] as SiteEditComponentConfig[])),
            tap((configs) => this.clonableFolderConfigs.set(configs))
        );
    }

    private parseXmlAppData(xmlString: string): SiteEditComponentConfig[] {
        const doc = new DOMParser().parseFromString(xmlString, "application/xml");

        if (doc.querySelector("parsererror")) {
            throw new Error("Invalid XML");
        }

        const SE_NS = "http://www.sdltridion.com/2011/SiteEdit";
        const XLINK_NS = "http://www.w3.org/1999/xlink";

        return Array.from(doc.getElementsByTagNameNS(SE_NS, "Component")).map((comp) => {
            const targetLoc = comp.getElementsByTagNameNS(SE_NS, "TargetLocation")[0];
            return {
                componentHref: comp.getAttributeNS(XLINK_NS, "href"),
                clone: comp.getElementsByTagNameNS(SE_NS, "Clone")[0]?.textContent?.trim() === "true",
                targetLocationHref: targetLoc ? targetLoc.getAttributeNS(XLINK_NS, "href") : null,
            };
        });
    }

    private processComponentCopyWorkflow(item: ComponentPresentationItem): Observable<ItemActionResponse | null> {
        const componentId = StringUtils.sanitizeIdentifier(item.Component.IdRef);

        return this.apiService.getItems<ComponentData>(`/items/${componentId}?useDynamicVersion=true`).pipe(
            // Copy, check out, clone linked components, rename, update and check in the parent component
            switchMap((componentData: ComponentData) =>
                this.copyComponent(componentId, componentData, item.Component.Title, true).pipe(
                    tap(({ checkinResponse, title }) => {
                        item.Component.Title = title;
                        item.Component.IdRef = checkinResponse.Id;
                    }),
                    map(({ checkinResponse }) => ({ componentData, checkinResponse }))
                )
            ),

            // Promote component to owning publication
            switchMap(({ componentData, checkinResponse }) => this.promoteComponent(componentData, checkinResponse)),

            catchError((err) => {
                console.error(`Failed to promote component ${componentId}`, err);
                return of(null);
            })
        );
    }

    /**
     * Copies a component (to its configured clone target folder, or its own folder), checks it out,
     * optionally clones the components linked from its Content, renames it and checks it in.
     * Returns the checked in component and the new title.
     */
    private copyComponent(sourceId: string, sourceData: ComponentData, sourceTitle: string, cloneLinkedItems: boolean, inheritedFolderId?: string): Observable<{ checkinResponse: ItemActionResponse; title: string }> {
        // Use the configured target folder only for the matching component; otherwise fall back to its own folder
        const matchedConfig = this.clonableFolderConfigs().find(
            (cfg) => cfg.componentHref && StringUtils.sanitizeIdentifier(cfg.componentHref) === sourceId
        );
        // Priority: own clone config, then the folder inherited from the parent's custom location, then own folder
        const customFolderId = matchedConfig?.targetLocationHref
            ? StringUtils.sanitizeIdentifier(matchedConfig.targetLocationHref)
            : inheritedFolderId;
        const destinationFolderId = customFolderId
            ?? StringUtils.sanitizeIdentifier(sourceData.LocationInfo.OrganizationalItem.IdRef);

        return this.apiService
            .postItem<ItemActionResponse>(`/items/${sourceId}/copy/${destinationFolderId}`, { makeUnique: true })
            .pipe(
                // Check out copied component
                switchMap((copyResponse: ItemActionResponse) =>
                    this.apiService.postItem<ItemActionResponse>(
                        `/items/${StringUtils.sanitizeIdentifier(copyResponse.Id)}/checkOut`, {}
                    )
                ),

                // Clone components linked from the Content and point the copy to the cloned ones
                switchMap((checkoutResponse: ItemActionResponse) => {
                    if (!cloneLinkedItems) {
                        return of(checkoutResponse);
                    }
                    return this.cloneComponentLinkedItems(checkoutResponse, customFolderId).pipe(
                        map((content) => {
                            checkoutResponse['Content'] = content;
                            return checkoutResponse;
                        })
                    );
                }),

                // Rename and update
                switchMap((checkoutResponse: ItemActionResponse) => {
                    const title = `${this.formPageData()?.name}_${sourceTitle}_${new Date().toISOString()}`;
                    checkoutResponse.Title = title;
                    return this.apiService
                        .updateItem<ItemActionResponse>(`/items/${StringUtils.sanitizeIdentifier(checkoutResponse.Id)}`, checkoutResponse)
                        .pipe(map((updateResponse: ItemActionResponse) => ({ updateResponse, title })));
                }),

                // Check in
                switchMap(({ updateResponse, title }) =>
                    this.apiService
                        .checkin<ItemActionResponse, CheckInPayload>(
                            `/items/${StringUtils.sanitizeIdentifier(updateResponse.Id)}/checkIn`, {}
                        )
                        .pipe(map((checkinResponse: ItemActionResponse) => ({ checkinResponse, title })))
                )
            );
    }

    private promoteComponent(componentData: ComponentData, checkinResponse: ItemActionResponse): Observable<ItemActionResponse> {
        const promotiondata = {
            DestinationRepositoryId: componentData.BluePrintInfo?.OwningRepository.IdRef,
            Instruction: {
                Mode: "FailOnError",
                Recursive: true,
            },
        };
        return this.apiService
            .postItem(`/items/${StringUtils.sanitizeIdentifier(checkinResponse.Id)}/promote`, promotiondata)
            .pipe(map(() => checkinResponse));
    }

    /**
     * Clones every component linked from the (checked out) component's Content, whatever the field names are,
     * including links inside embedded fields. Returns the Content with the links pointing to the clones.
     * Multimedia link fields (per the schema) are left as they are.
     */
    private cloneComponentLinkedItems(component: ItemActionResponse, folderId?: string): Observable<Record<string, unknown>> {
        const content = (component['Content'] as Record<string, unknown>) ?? {};
        const schemaId = StringUtils.sanitizeIdentifier((component['Schema'] as TridionItemReference | undefined)?.IdRef ?? '');

        const schemaFields$ = schemaId
            ? this.apiService.getItems<{ Fields?: Record<string, { $type?: string }> }>(`/items/${schemaId}?useDynamicVersion=true`).pipe(
                map((schema) => schema.Fields ?? {}),
                catchError(() => of({} as Record<string, { $type?: string }>))
            )
            : of({} as Record<string, { $type?: string }>);

        return schemaFields$.pipe(
            switchMap((fields) => {
                const skip = new Set(Object.entries(fields)
                    .filter(([, field]) => /^MultimediaLink/i.test(field?.$type ?? ''))
                    .map(([name]) => name)
                );
                const result: Record<string, unknown> = { ...content };
                const requests = Object.keys(content)
                    .filter((name) => !name.startsWith('$') && !skip.has(name))
                    .map((name) => this.cloneLinksIn(content[name], folderId).pipe(map((value) => { result[name] = value; })));

                return requests.length ? forkJoin(requests).pipe(map(() => result)) : of(result);
            })
        );
    }

    private isComponentLink(value: unknown): value is TridionItemReference {
        const link = value as TridionItemReference | null;
        // Component ids have no item type suffix (tcm:pub-item); folders, keywords etc. do (tcm:pub-item-type)
        return !!link && typeof link === 'object' && link.$type === 'Link'
            && /^tcm:\d+-\d+$/.test(link.IdRef ?? '');
    }

    /** Walks a field value (single, array or embedded) and replaces every component link with its clone. */
    private cloneLinksIn(value: unknown, folderId?: string): Observable<unknown> {
        if (Array.isArray(value)) {
            return value.length ? forkJoin(value.map((entry) => this.cloneLinksIn(entry, folderId))) : of(value);
        }
        if (this.isComponentLink(value)) {
            return this.cloneLinkedComponent(value, folderId);
        }
        if (value && typeof value === 'object') {
            const obj = value as Record<string, unknown>;
            const keys = Object.keys(obj).filter((key) => !key.startsWith('$'));
            if (!keys.length) {
                return of(value);
            }
            const copy: Record<string, unknown> = { ...obj };
            return forkJoin(keys.map((key) => this.cloneLinksIn(obj[key], folderId).pipe(map((v) => { copy[key] = v; })))).pipe(map(() => copy));
        }
        return of(value);
    }

    /** Clones one linked component and returns a link to the clone; keeps the original link if cloning fails. */
    private cloneLinkedComponent(link: TridionItemReference, folderId?: string): Observable<TridionItemReference> {
        if (!link?.IdRef) {
            return of(link);
        }
        const childId = StringUtils.sanitizeIdentifier(link.IdRef);

        // The same component can be linked from several fields/components: clone it once and share the result
        const cached = this.clonedLinkCache.get(childId);
        if (cached) {
            return cached;
        }

        const clone$ = this.apiService.getItems<ComponentData>(`/items/${childId}?useDynamicVersion=true`).pipe(
            switchMap((childData: ComponentData): Observable<TridionItemReference> => {
                // Multimedia components are not cloned: keep the original link
                if (childData.ComponentType === 'Multimedia') {
                    return of(link);
                }
                return this.copyComponent(childId, childData, link.Title ?? childData.Title, false, folderId).pipe(
                    // Promote the checked in clone to the owning publication, like the parent
                    switchMap(({ checkinResponse, title }) =>
                        this.promoteComponent(childData, checkinResponse).pipe(map(() => ({ checkinResponse, title })))
                    ),
                    map(({ checkinResponse, title }): TridionItemReference => ({
                        ...link,
                        IdRef: checkinResponse.Id,
                        Title: title
                    }))
                );
            }),
            catchError((err) => {
                console.error(`Failed to clone linked component ${childId}`, err);
                return of(link);
            }),
            shareReplay({ bufferSize: 1, refCount: false })
        );

        this.clonedLinkCache.set(childId, clone$);
        return clone$;
    }

    updateFormData(formPageData: { name: string; filename: string; }) {
        this._formPageData.set(formPageData)
    }

    createPage<PageResponse>(): Observable<PageResponse> {
        const pageData = this.defaultPageStructure()
        return this.apiService.postItem(`/items?autoCheckIn=true`, pageData)
    }

    updateNewPageId(pageId: string) {
        this._createdPageId.set(pageId)
    }

    getOrganizationalItems(id: string) {
        const tcmid = StringUtils.sanitizeIdentifier(id)
        const url = `/items/${tcmid}/items?useDynamicVersion=true&rloItemTypes=StructureGroup&recursive=true&details=IdAndTitleOnly`
        this.apiService.getItems<StructureGroup[]>(url).subscribe(strGroup => {
            this._structureGroup.set(strGroup)
        })
    }

    getDefaultPageModel(structuregroupId: string): Observable<PageStructure> {
        return this.apiService.getItems<PageStructure>(`/item/defaultModel/Page?containerId=${encodeURIComponent(structuregroupId)}`)
            .pipe(
                tap((pageStructure: PageStructure) => {
                    const currentForm = this.formPageData();
                    const selectedType = this.selectedPageType();

                    pageStructure.IsPageTemplateInherited = false;
                    if (currentForm) {
                        pageStructure.Title = currentForm.name;
                        pageStructure.FileName = currentForm.filename;
                    }
                    if (selectedType) {
                        pageStructure.PageTemplate = {
                            $type: "Link",
                            IdRef: selectedType.pageTemplate?.templateId,
                            Title: selectedType.pageTemplate?.templateTitle
                        };
                        pageStructure.RegionSchema = {
                            $type: "Link",
                            IdRef: selectedType.pageSchema?.schemaId,
                            Title: selectedType.pageSchema?.schemaTitle
                        };
                        pageStructure.MetadataSchema = {
                            $type: "Link",
                            IdRef: selectedType.pageSchema?.schemaId,
                            Title: selectedType.pageSchema?.schemaTitle
                        }
                    }

                    this._defaultPageStructure.set(pageStructure);
                })
            );
    }

    geteFolderItems(selectedStrGroupId: string): Observable<FolderItem[]> {
        const tcmId = StringUtils.sanitizeIdentifier(selectedStrGroupId)
        return this.apiService.getItems(`/items/${tcmId}/items?useDynamicVersion=true&recursive=false&details=Contentless`)
    }
}