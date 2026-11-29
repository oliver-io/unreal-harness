#pragma once

#include "CoreMinimal.h"
#include "Json.h"

class UBlueprint;
class UClass;
class USCS_Node;
class USceneComponent;
class USimpleConstructionScript;

/**
 * Validation + engine-precondition guards for `bp_add_component`
 * (FMCPBlueprintCommands::HandleAddComponentToBlueprint).
 *
 * Every function here is a pure check or a narrowly-scoped mutation mirroring an
 * engine code path; each returns a ready structured-error response (or nullptr /
 * a valid value on success) so the handler never reaches an engine `check()` or
 * null dereference. The crash paths these guard are documented in
 * docs/BUGS.md ("bp_add_component engine preconditions").
 *
 * Shared by the dry-run and the commit path — that sharing IS the validation
 * parity the dry-run contract requires.
 */
namespace MCPBlueprintComponentPreflight
{
    /** Where a requested `parent_component` resolved. Exactly one pointer is set
     *  when found; all null means "not found". */
    struct FParentTarget
    {
        /** A node in THIS Blueprint's own SimpleConstructionScript. */
        USCS_Node* OwnNode = nullptr;
        /** A node inherited from a parent Blueprint's SimpleConstructionScript. */
        USCS_Node* InheritedNode = nullptr;
        /** A native (C++) scene component on the first native parent class. */
        const USceneComponent* NativeTemplate = nullptr;

        bool IsFound() const { return OwnNode || InheritedNode || NativeTemplate; }
        /** "blueprint" | "inherited_blueprint" | "native" | "" */
        const TCHAR* Origin() const;
    };

    /**
     * Can this Blueprint host SCS components at all?
     * Returns nullptr when it can; otherwise a structured error. On success,
     * bOutMissingScs is true when the Blueprint supports a construction script
     * but does not have one yet (the commit path must create it first — see
     * EnsureConstructionScript).
     */
    TSharedPtr<FJsonObject> ValidateHost(UBlueprint* Blueprint, const FString& BlueprintRef, bool& bOutMissingScs);

    /**
     * Create the SimpleConstructionScript for a Blueprint that supports one but
     * lacks it, exactly as the engine does on load / on opening the Blueprint
     * editor. Only call after ValidateHost returned nullptr with bOutMissingScs.
     */
    USimpleConstructionScript* EnsureConstructionScript(UBlueprint* Blueprint);

    /** Resolve `component_type` to an instantiable UActorComponent class.
     *  Returns nullptr and fills OutError on failure. */
    UClass* ResolveComponentClass(const FString& ComponentType, TSharedPtr<FJsonObject>& OutError);

    /** Is `component_name` a legal SCS variable / template object name? */
    TSharedPtr<FJsonObject> ValidateComponentName(const FString& ComponentName);

    /** Resolve `parent_component` across own SCS → parent-Blueprint SCS → native components. */
    FParentTarget ResolveParent(UBlueprint* Blueprint, const FString& ParentComponentName);

    /**
     * Validate the attach relationship. ExistingNode is the same-named node when
     * this call is an in-place update (else nullptr).
     */
    TSharedPtr<FJsonObject> ValidateAttachment(
        const UClass* ComponentClass,
        const FParentTarget& Parent,
        USCS_Node* ExistingNode,
        const FString& ComponentName,
        const FString& ParentComponentName);
}
