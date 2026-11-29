// Engine-precondition guards for bp_add_component. See the header for the role of
// each function and docs/BUGS.md ("bp_add_component engine preconditions") for the
// engine source lines each guard answers to.

#include "Commands/MCPBlueprintComponentPreflight.h"
#include "Commands/MCPCommonUtils.h"

#include "Components/ActorComponent.h"
#include "Components/SceneComponent.h"
#include "Engine/Blueprint.h"
#include "Engine/BlueprintGeneratedClass.h"
#include "Engine/SCS_Node.h"
#include "Engine/SimpleConstructionScript.h"
#include "Kismet2/BlueprintEditorUtils.h"
#include "UObject/Class.h"
#include "UObject/NameTypes.h"
#include "UObject/UObjectIterator.h"
#include "UObject/UnrealType.h"

namespace MCPBlueprintComponentPreflight
{
    const TCHAR* FParentTarget::Origin() const
    {
        if (OwnNode) return TEXT("blueprint");
        if (InheritedNode) return TEXT("inherited_blueprint");
        if (NativeTemplate) return TEXT("native");
        return TEXT("");
    }

    TSharedPtr<FJsonObject> ValidateHost(UBlueprint* Blueprint, const FString& BlueprintRef, bool& bOutMissingScs)
    {
        bOutMissingScs = false;
        if (!Blueprint)
        {
            return FMCPCommonUtils::CreateErrorResponse(
                FString::Printf(TEXT("Blueprint not found: %s"), *BlueprintRef),
                EMCPErrorCode::AssetNotFound,
                TEXT("Use asset_list (filter_type='Blueprint') to discover Blueprints. Names are case-sensitive."));
        }

        // Orphaned Blueprint: the parent class failed to resolve at load (parent
        // asset renamed/deleted, or its C++ module is not loaded). The engine's
        // component-name generator dereferences the first native parent class's
        // CDO unconditionally (USimpleConstructionScript::GenerateListOfExistingNames),
        // so reaching CreateNode with a null ParentClass is an access violation.
        if (!Blueprint->ParentClass)
        {
            return FMCPCommonUtils::CreateErrorResponse(
                FString::Printf(TEXT("Blueprint '%s' is orphaned (its parent class is unresolved) — cannot add components"), *BlueprintRef),
                EMCPErrorCode::UnsupportedClass,
                TEXT("The Blueprint's ParentClass is null: its parent asset was renamed/removed or the parent's C++ module is not loaded (bp_get_parent_class reports orphaned:true). Nothing was changed. Restore the parent first — rename the parent asset back or run asset_fixup_redirectors, or load/rebuild the module that defines the parent class — then reload the Blueprint and retry. bp_reparent deliberately refuses orphaned Blueprints (it would discard the construction script)."));
        }

        UClass* GeneratedClass = Blueprint->GeneratedClass;
        if (!GeneratedClass || !GeneratedClass->IsChildOf(UObject::StaticClass()) || !Cast<UBlueprintGeneratedClass>(GeneratedClass))
        {
            return FMCPCommonUtils::CreateErrorResponse(
                FString::Printf(TEXT("Blueprint '%s' has no generated class — cannot add components"), *BlueprintRef),
                EMCPErrorCode::UnsupportedClass,
                TEXT("Component templates are owned by the Blueprint's generated class, which is missing (the Blueprint has never compiled, or failed to load completely). Nothing was changed. Run bp_compile on it and fix any reported errors, then retry."));
        }

        if (!FBlueprintEditorUtils::SupportsConstructionScript(Blueprint))
        {
            return FMCPCommonUtils::CreateErrorResponse(
                FString::Printf(TEXT("Blueprint '%s' (parent %s) does not support components"),
                    *BlueprintRef, *Blueprint->ParentClass->GetName()),
                EMCPErrorCode::UnsupportedClass,
                TEXT("Only Actor-derived Blueprints have a construction script that can host components. This Blueprint is not Actor-based (e.g. an ActorComponent, AnimInstance, UserWidget or plain UObject child) or is an interface / macro library / function library / level-script / const Blueprint. Nothing was changed. Add the component to an Actor Blueprint instead."));
        }

        USimpleConstructionScript* SCS = Blueprint->SimpleConstructionScript;
        if (!SCS)
        {
            // Supported but absent: the engine itself creates one on PostLoad and on
            // opening the Blueprint editor. The commit path does the same.
            bOutMissingScs = true;
            return nullptr;
        }

        // The engine resolves the owning Blueprint FROM the construction script
        // (outer class → ClassGeneratedBy) and check()s it. A construction script
        // not owned by this Blueprint's generated class would trip that check or
        // create the template under the wrong class.
        if (SCS->GetBlueprint() != Blueprint)
        {
            return FMCPCommonUtils::CreateErrorResponse(
                FString::Printf(TEXT("Blueprint '%s' has an inconsistent construction script — cannot add components"), *BlueprintRef),
                EMCPErrorCode::UnsupportedClass,
                TEXT("The Blueprint's SimpleConstructionScript is not owned by its own generated class (a partially-loaded or hand-duplicated asset). Nothing was changed. Run bp_compile, then asset_save and reload the Blueprint; if it persists the asset needs repair in the Blueprint editor."));
        }

        return nullptr;
    }

    USimpleConstructionScript* EnsureConstructionScript(UBlueprint* Blueprint)
    {
        if (!Blueprint)
        {
            return nullptr;
        }
        if (Blueprint->SimpleConstructionScript)
        {
            return Blueprint->SimpleConstructionScript;
        }
        UClass* GeneratedClass = Blueprint->GeneratedClass;
        if (!GeneratedClass)
        {
            return nullptr;
        }
        // Mirrors UBlueprint::PostLoad and FBlueprintEditor::EnsureBlueprintIsUpToDate:
        // outer = the generated class, transactional, and registered on the class.
        Blueprint->Modify();
        USimpleConstructionScript* NewScs = NewObject<USimpleConstructionScript>(GeneratedClass);
        NewScs->SetFlags(RF_Transactional);
        Blueprint->SimpleConstructionScript = NewScs;
        if (UBlueprintGeneratedClass* BPGC = Cast<UBlueprintGeneratedClass>(GeneratedClass))
        {
            BPGC->SimpleConstructionScript = NewScs;
        }
        return NewScs;
    }

    UClass* ResolveComponentClass(const FString& ComponentType, TSharedPtr<FJsonObject>& OutError)
    {
        UClass* ComponentClass = nullptr;

        if (ComponentType.Contains(TEXT("/")) || ComponentType.Contains(TEXT(".")))
        {
            // Full path: /Script/Module.Class or /Game/BP_Foo.BP_Foo_C.
            ComponentClass = LoadClass<UActorComponent>(nullptr, *ComponentType);
        }
        else
        {
            // Short name. UClass::GetName() carries no 'U' prefix, so accept the
            // name as given, with a leading 'U' stripped, and with "Component" appended.
            TArray<FString> Candidates;
            Candidates.Add(ComponentType);

            FString Stripped = ComponentType;
            if (Stripped.Len() > 1 && Stripped[0] == TEXT('U') && FChar::IsUpper(Stripped[1]))
            {
                Stripped = Stripped.RightChop(1);
                Candidates.Add(Stripped);
            }
            if (!ComponentType.EndsWith(TEXT("Component")))
            {
                Candidates.Add(ComponentType + TEXT("Component"));
                if (Stripped != ComponentType)
                {
                    Candidates.Add(Stripped + TEXT("Component"));
                }
            }

            UClass* AbstractMatch = nullptr;
            for (TObjectIterator<UClass> It; It && !ComponentClass; ++It)
            {
                UClass* Cls = *It;
                if (!Cls->IsChildOf(UActorComponent::StaticClass())) continue;
                if (Cls->HasAnyClassFlags(CLASS_Deprecated | CLASS_NewerVersionExists)) continue;
                if (!Candidates.Contains(Cls->GetName())) continue;
                if (Cls->HasAnyClassFlags(CLASS_Abstract))
                {
                    // Remember it so the error can say "abstract" instead of "unknown".
                    AbstractMatch = Cls;
                    continue;
                }
                ComponentClass = Cls;
            }
            if (!ComponentClass)
            {
                ComponentClass = AbstractMatch;
            }
        }

        if (!ComponentClass || !ComponentClass->IsChildOf(UActorComponent::StaticClass()))
        {
            OutError = FMCPCommonUtils::CreateErrorResponse(
                FString::Printf(
                    TEXT("Unknown component type: '%s'. Pass a class name (e.g. 'StaticMeshComponent') or a "
                         "fully-qualified path (e.g. '/Script/MyGame.MyComponent')."),
                    *ComponentType),
                EMCPErrorCode::ClassNotLoaded,
                TEXT("`component_type` did not resolve to a UActorComponent subclass. Accepts a short name (`StaticMeshComponent`), U-prefixed (`UStaticMeshComponent`), or a full class path. For a game-module component, ensure the module is loaded; class_query(parent='ActorComponent', name_pattern=…) lists candidates."));
            return nullptr;
        }

        // Instantiating an abstract class makes the engine ensure() and null the
        // template out on save (StaticAllocateObjectErrorTests) — a corrupt node.
        if (ComponentClass->HasAnyClassFlags(CLASS_Abstract))
        {
            OutError = FMCPCommonUtils::CreateErrorResponse(
                FString::Printf(TEXT("Component class '%s' is abstract and cannot be instantiated"), *ComponentClass->GetPathName()),
                EMCPErrorCode::UnsupportedClass,
                TEXT("Pick a concrete subclass — class_query(parent=<this class>, recursive=true) lists them (is_abstract:false)."));
            return nullptr;
        }
        if (ComponentClass->HasAnyClassFlags(CLASS_Deprecated | CLASS_NewerVersionExists))
        {
            OutError = FMCPCommonUtils::CreateErrorResponse(
                FString::Printf(TEXT("Component class '%s' is deprecated or a stale (replaced) class"), *ComponentClass->GetPathName()),
                EMCPErrorCode::UnsupportedClass,
                TEXT("The class is flagged Deprecated or has been superseded by a newer compiled version. Re-resolve the class by its asset/class path (compile the owning Blueprint first if it is a Blueprint component)."));
            return nullptr;
        }
        // Same refusal the editor's own Add Component path makes
        // (USubobjectDataSubsystem::AddNewSubobject): a "Within" class cannot be
        // outered to a Blueprint generated class.
        if (ComponentClass->ClassWithin && ComponentClass->ClassWithin != UObject::StaticClass())
        {
            OutError = FMCPCommonUtils::CreateErrorResponse(
                FString::Printf(TEXT("Component class '%s' has \"Within\" markup and cannot be added to a Blueprint"), *ComponentClass->GetPathName()),
                EMCPErrorCode::UnsupportedClass,
                TEXT("This component may only exist inside a specific owner class; it cannot be a Blueprint construction-script component."));
            return nullptr;
        }
        return ComponentClass;
    }

    TSharedPtr<FJsonObject> ValidateComponentName(const FString& ComponentName)
    {
        // The template object is named "<name>_GEN_VARIABLE"; both must fit an FName.
        const int32 MaxLen = NAME_SIZE - USimpleConstructionScript::ComponentTemplateNameSuffix.Len() - 1;
        if (ComponentName.IsEmpty() || ComponentName.Len() > MaxLen)
        {
            return FMCPCommonUtils::CreateErrorResponse(
                FString::Printf(TEXT("'component_name' must be 1-%d characters (got %d)"), MaxLen, ComponentName.Len()),
                EMCPErrorCode::InvalidArgument,
                TEXT("Pass a short identifier-style name, e.g. `BodyMesh`."));
        }
        FText Reason;
        if (!FName::IsValidXName(ComponentName, INVALID_OBJECTNAME_CHARACTERS, &Reason))
        {
            return FMCPCommonUtils::CreateErrorResponse(
                FString::Printf(TEXT("'component_name' \"%s\" is not a valid object name: %s"), *ComponentName, *Reason.ToString()),
                EMCPErrorCode::InvalidArgument,
                TEXT("Component names become a Blueprint variable and a UObject name: no spaces, dots, slashes, quotes or other punctuation. Use letters, digits and underscores, e.g. `Body_Mesh`."));
        }
        return nullptr;
    }

    FParentTarget ResolveParent(UBlueprint* Blueprint, const FString& ParentComponentName)
    {
        FParentTarget Out;
        if (!Blueprint || ParentComponentName.IsEmpty() || ParentComponentName.Len() >= NAME_SIZE)
        {
            return Out;
        }

        // 1. This Blueprint's own construction script.
        if (USimpleConstructionScript* SCS = Blueprint->SimpleConstructionScript)
        {
            for (USCS_Node* Node : SCS->GetAllNodes())
            {
                if (Node && Node->GetVariableName().ToString() == ParentComponentName)
                {
                    Out.OwnNode = Node;
                    return Out;
                }
            }
        }

        // 2. A component added by a parent Blueprint.
        UClass* ParentClass = Blueprint->ParentClass;
        for (UClass* Cls = ParentClass; Cls; Cls = Cls->GetSuperClass())
        {
            UBlueprintGeneratedClass* BPGC = Cast<UBlueprintGeneratedClass>(Cls);
            if (!BPGC || !BPGC->SimpleConstructionScript)
            {
                continue;
            }
            for (USCS_Node* Node : BPGC->SimpleConstructionScript->GetAllNodes())
            {
                if (Node && Node->GetVariableName().ToString() == ParentComponentName)
                {
                    Out.InheritedNode = Node;
                    return Out;
                }
            }
        }

        // 3. A native (C++) component: by member-variable name (e.g. "Mesh"), then
        //    by default-subobject name (e.g. "CharacterMesh0").
        UClass* NativeClass = FBlueprintEditorUtils::FindFirstNativeClass(ParentClass);
        UObject* NativeCDO = NativeClass ? NativeClass->GetDefaultObject() : nullptr;
        if (NativeCDO)
        {
            if (const FObjectPropertyBase* Prop = FindFProperty<FObjectPropertyBase>(NativeClass, FName(*ParentComponentName)))
            {
                Out.NativeTemplate = Cast<USceneComponent>(Prop->GetObjectPropertyValue_InContainer(NativeCDO));
            }
            if (!Out.NativeTemplate)
            {
                Out.NativeTemplate = Cast<USceneComponent>(NativeCDO->GetDefaultSubobjectByName(FName(*ParentComponentName)));
            }
        }
        return Out;
    }

    TSharedPtr<FJsonObject> ValidateAttachment(
        const UClass* ComponentClass,
        const FParentTarget& Parent,
        USCS_Node* ExistingNode,
        const FString& ComponentName,
        const FString& ParentComponentName)
    {
        if (ParentComponentName.IsEmpty())
        {
            return nullptr;
        }
        if (!Parent.IsFound())
        {
            return FMCPCommonUtils::CreateErrorResponse(
                FString::Printf(TEXT("Parent component not found: %s"), *ParentComponentName),
                EMCPErrorCode::NodeNotFound,
                TEXT("`parent_component` matched no component on this Blueprint, on a parent Blueprint, or among the native parent class's scene components. bp_list_components lists this Blueprint's own; bp_read(include_inherited_components=true) lists inherited ones. Omit `parent_component` to attach at the root."));
        }

        // Only scene components take part in the attachment hierarchy. Nesting a
        // non-scene component (or nesting under one) leaves an SCS child node the
        // construction script cannot attach.
        if (!ComponentClass || !ComponentClass->IsChildOf(USceneComponent::StaticClass()))
        {
            return FMCPCommonUtils::CreateErrorResponse(
                FString::Printf(TEXT("'%s' is not a scene component and cannot be attached under '%s'"),
                    ComponentClass ? *ComponentClass->GetName() : TEXT("None"), *ParentComponentName),
                EMCPErrorCode::InvalidArgument,
                TEXT("Only USceneComponent subclasses have a transform and a parent. Omit `parent_component` for non-scene components (movement, ability, logic components) — they are added at the root."));
        }
        USCS_Node* ParentNode = Parent.OwnNode ? Parent.OwnNode : Parent.InheritedNode;
        if (ParentNode && !Cast<USceneComponent>(ParentNode->ComponentTemplate))
        {
            return FMCPCommonUtils::CreateErrorResponse(
                FString::Printf(TEXT("Parent component '%s' is not a scene component — nothing can be attached to it"), *ParentComponentName),
                EMCPErrorCode::InvalidArgument,
                TEXT("Choose a parent that is a USceneComponent subclass (bp_list_components shows each component's class), or omit `parent_component`."));
        }

        // In-place update: refuse self-parenting and cycles (a cyclic SCS tree
        // recurses without bound when the construction script is walked).
        if (ExistingNode && Parent.OwnNode)
        {
            if (Parent.OwnNode == ExistingNode)
            {
                return FMCPCommonUtils::CreateErrorResponse(
                    FString::Printf(TEXT("Component '%s' cannot be its own parent"), *ComponentName),
                    EMCPErrorCode::CircularDependency,
                    TEXT("`parent_component` must name a different component."));
            }
            if (Parent.OwnNode->IsChildOf(ExistingNode))
            {
                return FMCPCommonUtils::CreateErrorResponse(
                    FString::Printf(TEXT("Cannot nest '%s' under '%s': '%s' is already a descendant of '%s'"),
                        *ComponentName, *ParentComponentName, *ParentComponentName, *ComponentName),
                    EMCPErrorCode::CircularDependency,
                    TEXT("Re-parenting a component under one of its own descendants would create a cycle. Move the descendant elsewhere first, or pick a different parent."));
            }
        }
        return nullptr;
    }
}
