#pragma once

#include "CoreMinimal.h"
#include "Json.h"

class UActorComponent;
class UBlueprint;
class UClass;
class USCS_Node;

/**
 * Resolves a component NAME on a Blueprint to the template object that holds
 * its defaults FOR THAT BLUEPRINT — including components the Blueprint only
 * inherits.
 *
 * A Blueprint sees three kinds of component:
 *
 *   - Own        — a node in this Blueprint's SimpleConstructionScript. Its
 *                  defaults live on `USCS_Node::ComponentTemplate`.
 *   - Inherited  — a node in a PARENT Blueprint's SimpleConstructionScript.
 *                  The parent's template must never be written from the child:
 *                  that would change the parent and every sibling. A child's
 *                  per-class defaults live in an OVERRIDE template owned by the
 *                  child's UInheritableComponentHandler, keyed by the parent's
 *                  node (FComponentKey) and created on first edit — exactly what
 *                  the Blueprint editor does when you edit an inherited
 *                  component's default (FSubobjectData::GetObjectForBlueprint).
 *   - Native     — a C++ default subobject. Each Blueprint class's CDO owns its
 *                  own instance of it, so the child's defaults are edited on the
 *                  component that hangs off THIS Blueprint's class default object.
 *
 * Shared by `bp_set_component_property`, the dotted-component form of
 * `bp_set_default_value`, and `bp_list_components`.
 */
namespace MCPBlueprintComponentTemplates
{
    enum class EOrigin : uint8
    {
        NotFound,
        Own,
        InheritedBlueprint,
        Native,
    };

    /** "blueprint" | "inherited_blueprint" | "native" | "" */
    const TCHAR* OriginToString(EOrigin Origin);

    struct FResolved
    {
        EOrigin Origin = EOrigin::NotFound;
        /** The SCS node (Own / InheritedBlueprint). Null for Native. */
        USCS_Node* Node = nullptr;
        /** Native only: the component on this Blueprint's class default object. */
        UActorComponent* NativeTemplate = nullptr;
        /** The class that DECLARES the component (this Blueprint's class for Own). */
        UClass* OwnerClass = nullptr;

        bool IsFound() const { return Origin != EOrigin::NotFound; }
    };

    /** Resolve `ComponentName`: own SCS → parent-Blueprint SCS → native components. */
    FResolved Resolve(UBlueprint* Blueprint, const FString& ComponentName);

    /**
     * Read-only: the template whose values this Blueprint currently uses for the
     * component (the child's override when one exists, else the inherited
     * template). Never creates anything.
     */
    UActorComponent* GetEffectiveTemplate(UBlueprint* Blueprint, const FResolved& Resolved);

    /** Does this Blueprint already hold an override template for an inherited node? */
    bool HasOverride(UBlueprint* Blueprint, const FResolved& Resolved);

    /**
     * The template to WRITE for this Blueprint. For an inherited Blueprint
     * component this returns the child's override template, creating it (and the
     * Blueprint's UInheritableComponentHandler) when absent; bOutCreatedOverride
     * reports that. Returns nullptr and fills OutError when it cannot.
     */
    UActorComponent* AcquireEditableTemplate(
        UBlueprint* Blueprint,
        const FResolved& Resolved,
        bool& bOutCreatedOverride,
        FString& OutError);

    /**
     * Undo AcquireEditableTemplate's creation when the write that needed it
     * failed, so a rejected call leaves no empty override record behind.
     * Only call when bOutCreatedOverride was true.
     */
    void DiscardCreatedOverride(UBlueprint* Blueprint, const FResolved& Resolved);

    /** What a property write on a component WOULD do, established without doing it. */
    struct FWritePreview
    {
        /** The template this Blueprint reads the component from today (never created by the preview). */
        FString EffectiveTemplatePath;
        /**
         * The template the real write would land on — the real call's `template_path`.
         * Own / native / an existing override: the effective template itself. An inherited
         * component with no override yet: the override the engine would create, named as
         * UInheritableComponentHandler::CreateOverridenComponentTemplate names it
         * (<this Blueprint's generated class>:<archetype name>, `ICH-` prefixed for an
         * inherited DefaultSceneRoot). Empty when it cannot be predicted (no generated class).
         */
        FString WriteTemplatePath;
        /** Inherited Blueprint component: this Blueprint already holds its own override template. */
        bool bHasOverride = false;
        /** Inherited Blueprint component with no override yet: the write would create one. */
        bool bWouldCreateOverride = false;
        /** The property's value now and after the write, as Unreal export text. */
        FString Before;
        FString After;
        bool bWouldChange = false;
        /**
         * Set when the preview failed because the property path or the value is
         * invalid for this component — the real write would fail the same way. (A
         * failure for any other reason — no template to read, a path that leaves the
         * template — leaves it false: the preview could not judge the write.)
         */
        bool bRejected = false;
    };

    /**
     * Dry run of `SetObjectPropertyByPath(<editable template>, DottedPath, Value)`.
     * Nothing the Blueprint owns is touched, no override is created and no UObject is
     * constructed: the path is walked on the effective template (read only), the
     * leaf property's VALUE is copied into a scratch buffer, and the value is applied
     * to that buffer by the real setter's per-type conversion — so the property path
     * and the value's type are validated — then exported before and after. (GAP-103:
     * duplicating the template itself crashed the editor for override templates.)
     * A path that descends into an object OUTSIDE the template (an asset reference)
     * is refused: the real write would change that shared object.
     * False with OutError when the write would fail (or cannot be previewed).
     */
    bool PreviewPropertyWrite(
        UBlueprint* Blueprint,
        const FResolved& Resolved,
        const FString& DottedPath,
        const TSharedPtr<FJsonValue>& Value,
        FWritePreview& OutPreview,
        FString& OutError);

    /**
     * Append one JSON entry per INHERITED component (parent-Blueprint SCS nodes,
     * then native components) to OutEntries. Each entry carries
     * `inherited:true`, `origin`, `owner_class`, and — for Blueprint-inherited
     * ones — `has_override`.
     */
    void AppendInheritedComponents(UBlueprint* Blueprint, TArray<TSharedPtr<FJsonValue>>& OutEntries);
}
