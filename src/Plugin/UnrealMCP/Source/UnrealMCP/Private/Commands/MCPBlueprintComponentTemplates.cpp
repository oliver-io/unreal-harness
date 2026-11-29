#include "Commands/MCPBlueprintComponentTemplates.h"

#include "Components/ActorComponent.h"
#include "Engine/Blueprint.h"
#include "Engine/BlueprintGeneratedClass.h"
#include "Engine/InheritableComponentHandler.h"
#include "Engine/SCS_Node.h"
#include "Engine/SimpleConstructionScript.h"
#include "GameFramework/Actor.h"
#include "UObject/UnrealType.h"

// Engine references (UE 5.7), read before writing this file:
//   - Engine/Classes/Engine/InheritableComponentHandler.h — FComponentKey(const USCS_Node*),
//     UInheritableComponentHandler::{GetOverridenComponentTemplate, CreateOverridenComponentTemplate,
//     RemoveOverridenComponentTemplate} (the latter two are WITH_EDITOR; this is an editor module).
//   - Engine/Private/Blueprint.cpp — UBlueprint::GetInheritableComponentHandler(bCreateIfNecessary):
//     CastChecked<UBlueprintGeneratedClass>(GeneratedClass), so GeneratedClass must be non-null.
//   - Editor/SubobjectDataInterface/Private/SubobjectData.cpp — FSubobjectData::GetObjectForBlueprint,
//     the Blueprint editor's own "edit an inherited component's default" path this mirrors.
//   - Engine/Private/SCS_Node.cpp — USCS_Node::GetActualComponentTemplate (the read side).

namespace
{
    AActor* GetActorCDO(UBlueprint* Blueprint)
    {
        UClass* GenClass = Blueprint ? Blueprint->GeneratedClass.Get() : nullptr;
        return GenClass ? Cast<AActor>(GenClass->GetDefaultObject()) : nullptr;
    }

    /** The member-variable name pointing at a native component, or NAME_None. */
    FName FindVariableNameForComponent(const UClass* OwnerClass, const UObject* CDO, const UActorComponent* Component)
    {
        for (TFieldIterator<FObjectPropertyBase> It(OwnerClass); It; ++It)
        {
            if (It->GetObjectPropertyValue_InContainer(CDO) == Component)
            {
                return It->GetFName();
            }
        }
        return NAME_None;
    }

    UInheritableComponentHandler* GetHandler(UBlueprint* Blueprint, bool bCreateIfNecessary)
    {
        // UBlueprint::GetInheritableComponentHandler CastChecked's GeneratedClass when it has to
        // create the handler — never let a null class reach it.
        if (!Blueprint || !Cast<UBlueprintGeneratedClass>(Blueprint->GeneratedClass))
        {
            return nullptr;
        }
        return Blueprint->GetInheritableComponentHandler(bCreateIfNecessary);
    }
}

namespace MCPBlueprintComponentTemplates
{
    const TCHAR* OriginToString(EOrigin Origin)
    {
        switch (Origin)
        {
        case EOrigin::Own:                return TEXT("blueprint");
        case EOrigin::InheritedBlueprint: return TEXT("inherited_blueprint");
        case EOrigin::Native:             return TEXT("native");
        default:                          return TEXT("");
        }
    }

    FResolved Resolve(UBlueprint* Blueprint, const FString& ComponentName)
    {
        FResolved Out;
        if (!Blueprint || ComponentName.IsEmpty() || ComponentName.Len() >= NAME_SIZE)
        {
            return Out;
        }

        // 1. This Blueprint's own construction script.
        if (USimpleConstructionScript* SCS = Blueprint->SimpleConstructionScript)
        {
            for (USCS_Node* Node : SCS->GetAllNodes())
            {
                if (Node && Node->GetVariableName().ToString() == ComponentName)
                {
                    Out.Origin = EOrigin::Own;
                    Out.Node = Node;
                    Out.OwnerClass = Blueprint->GeneratedClass;
                    return Out;
                }
            }
        }

        // 2. A component declared by a parent Blueprint (nearest ancestor first).
        for (UClass* Cls = Blueprint->ParentClass; Cls; Cls = Cls->GetSuperClass())
        {
            UBlueprintGeneratedClass* BPGC = Cast<UBlueprintGeneratedClass>(Cls);
            if (!BPGC || !BPGC->SimpleConstructionScript)
            {
                continue;
            }
            for (USCS_Node* Node : BPGC->SimpleConstructionScript->GetAllNodes())
            {
                if (Node && Node->GetVariableName().ToString() == ComponentName)
                {
                    Out.Origin = EOrigin::InheritedBlueprint;
                    Out.Node = Node;
                    Out.OwnerClass = BPGC;
                    return Out;
                }
            }
        }

        // 3. A native (C++) component, addressed on THIS Blueprint's class default object:
        //    by member-variable name (e.g. "Mesh"), then by subobject name (e.g. "CharacterMesh0").
        if (AActor* CDO = GetActorCDO(Blueprint))
        {
            UClass* GenClass = CDO->GetClass();
            UActorComponent* Found = nullptr;
            if (const FObjectPropertyBase* Prop = FindFProperty<FObjectPropertyBase>(GenClass, FName(*ComponentName)))
            {
                Found = Cast<UActorComponent>(Prop->GetObjectPropertyValue_InContainer(CDO));
            }
            if (!Found)
            {
                TInlineComponentArray<UActorComponent*> Components;
                CDO->GetComponents(Components);
                for (UActorComponent* Component : Components)
                {
                    if (Component && Component->GetName() == ComponentName)
                    {
                        Found = Component;
                        break;
                    }
                }
            }
            // Only a component that really belongs to this class default object is editable
            // here; a property pointing anywhere else is not this Blueprint's to write.
            if (Found && Found->GetOuter() == CDO)
            {
                Out.Origin = EOrigin::Native;
                Out.NativeTemplate = Found;
                for (UClass* Cls = GenClass; Cls; Cls = Cls->GetSuperClass())
                {
                    if (Cls->HasAnyClassFlags(CLASS_Native))
                    {
                        Out.OwnerClass = Cls;
                        break;
                    }
                }
            }
        }
        return Out;
    }

    bool HasOverride(UBlueprint* Blueprint, const FResolved& Resolved)
    {
        if (Resolved.Origin != EOrigin::InheritedBlueprint || !Resolved.Node)
        {
            return false;
        }
        const UInheritableComponentHandler* Handler = GetHandler(Blueprint, /*bCreateIfNecessary=*/false);
        return Handler && Handler->GetOverridenComponentTemplate(FComponentKey(Resolved.Node)) != nullptr;
    }

    UActorComponent* GetEffectiveTemplate(UBlueprint* Blueprint, const FResolved& Resolved)
    {
        switch (Resolved.Origin)
        {
        case EOrigin::Own:
            return Resolved.Node ? Resolved.Node->ComponentTemplate.Get() : nullptr;
        case EOrigin::Native:
            return Resolved.NativeTemplate;
        case EOrigin::InheritedBlueprint:
        {
            if (!Resolved.Node)
            {
                return nullptr;
            }
            if (UBlueprintGeneratedClass* BPGC = Blueprint ? Cast<UBlueprintGeneratedClass>(Blueprint->GeneratedClass) : nullptr)
            {
                // Walks this class and its ancestors for the nearest override, else the original.
                return Resolved.Node->GetActualComponentTemplate(BPGC);
            }
            return Resolved.Node->ComponentTemplate.Get();
        }
        default:
            return nullptr;
        }
    }

    UActorComponent* AcquireEditableTemplate(
        UBlueprint* Blueprint,
        const FResolved& Resolved,
        bool& bOutCreatedOverride,
        FString& OutError)
    {
        bOutCreatedOverride = false;

        switch (Resolved.Origin)
        {
        case EOrigin::Own:
            if (Resolved.Node && Resolved.Node->ComponentTemplate)
            {
                return Resolved.Node->ComponentTemplate.Get();
            }
            OutError = TEXT("the component has no template object");
            return nullptr;

        case EOrigin::Native:
            if (Resolved.NativeTemplate)
            {
                return Resolved.NativeTemplate;
            }
            OutError = TEXT("the native component could not be found on this Blueprint's class default object");
            return nullptr;

        case EOrigin::InheritedBlueprint:
        {
            if (!Resolved.Node || !Blueprint)
            {
                OutError = TEXT("the inherited component node is no longer valid");
                return nullptr;
            }
            const FComponentKey Key(Resolved.Node);
            if (!Key.IsValid() || !Blueprint->ParentClass || !Blueprint->ParentClass->IsChildOf(Key.GetComponentOwner()))
            {
                OutError = TEXT("the inherited component cannot be overridden from this Blueprint (its declaring class is not an ancestor, or the parent node has no valid variable GUID — recompile the parent Blueprint)");
                return nullptr;
            }
            if (!Cast<UBlueprintGeneratedClass>(Blueprint->GeneratedClass))
            {
                OutError = TEXT("this Blueprint has no generated class yet — compile it (bp_compile) before overriding an inherited component");
                return nullptr;
            }
            UInheritableComponentHandler* Handler = GetHandler(Blueprint, /*bCreateIfNecessary=*/true);
            if (!Handler)
            {
                OutError = TEXT("inheritable component overrides are disabled for this project ([Kismet] bEnableInheritableComponents=false in the engine ini)");
                return nullptr;
            }
            if (UActorComponent* Existing = Handler->GetOverridenComponentTemplate(Key))
            {
                return Existing;
            }
            Blueprint->Modify();
            Handler->Modify();
            UActorComponent* Created = Handler->CreateOverridenComponentTemplate(Key);
            if (!Created)
            {
                OutError = TEXT("the engine could not create an override template (no archetype found for the inherited component)");
                return nullptr;
            }
            bOutCreatedOverride = true;
            return Created;
        }

        default:
            OutError = TEXT("component not found");
            return nullptr;
        }
    }

    void DiscardCreatedOverride(UBlueprint* Blueprint, const FResolved& Resolved)
    {
        if (Resolved.Origin != EOrigin::InheritedBlueprint || !Resolved.Node)
        {
            return;
        }
        if (UInheritableComponentHandler* Handler = GetHandler(Blueprint, /*bCreateIfNecessary=*/false))
        {
            Handler->RemoveOverridenComponentTemplate(FComponentKey(Resolved.Node));
        }
    }

    void AppendInheritedComponents(UBlueprint* Blueprint, TArray<TSharedPtr<FJsonValue>>& OutEntries)
    {
        if (!Blueprint)
        {
            return;
        }

        // Names already claimed by a nearer class shadow the same name further up.
        TSet<FName> Seen;
        if (USimpleConstructionScript* OwnSCS = Blueprint->SimpleConstructionScript)
        {
            for (USCS_Node* Node : OwnSCS->GetAllNodes())
            {
                if (Node)
                {
                    Seen.Add(Node->GetVariableName());
                }
            }
        }

        // Parent-Blueprint SCS nodes.
        for (UClass* Cls = Blueprint->ParentClass; Cls; Cls = Cls->GetSuperClass())
        {
            UBlueprintGeneratedClass* BPGC = Cast<UBlueprintGeneratedClass>(Cls);
            if (!BPGC || !BPGC->SimpleConstructionScript)
            {
                continue;
            }
            for (USCS_Node* Node : BPGC->SimpleConstructionScript->GetAllNodes())
            {
                if (!Node || Seen.Contains(Node->GetVariableName()))
                {
                    continue;
                }
                Seen.Add(Node->GetVariableName());

                FResolved Resolved;
                Resolved.Origin = EOrigin::InheritedBlueprint;
                Resolved.Node = Node;
                Resolved.OwnerClass = BPGC;

                TSharedPtr<FJsonObject> Entry = MakeShared<FJsonObject>();
                Entry->SetStringField(TEXT("name"), Node->GetVariableName().ToString());
                if (Node->ComponentClass)
                {
                    Entry->SetStringField(TEXT("class"), Node->ComponentClass->GetPathName());
                }
                if (Node->ParentComponentOrVariableName != NAME_None)
                {
                    Entry->SetStringField(TEXT("parent_component"), Node->ParentComponentOrVariableName.ToString());
                }
                Entry->SetNumberField(TEXT("child_count"), Node->GetChildNodes().Num());
                Entry->SetBoolField(TEXT("inherited"), true);
                Entry->SetStringField(TEXT("origin"), OriginToString(EOrigin::InheritedBlueprint));
                Entry->SetStringField(TEXT("owner_class"), BPGC->GetPathName());
                Entry->SetBoolField(TEXT("has_override"), HasOverride(Blueprint, Resolved));
                OutEntries.Add(MakeShared<FJsonValueObject>(Entry));
            }
        }

        // Native components, read off this Blueprint's class default object.
        if (AActor* CDO = GetActorCDO(Blueprint))
        {
            UClass* GenClass = CDO->GetClass();
            UClass* NativeClass = nullptr;
            for (UClass* Cls = GenClass; Cls; Cls = Cls->GetSuperClass())
            {
                if (Cls->HasAnyClassFlags(CLASS_Native))
                {
                    NativeClass = Cls;
                    break;
                }
            }

            TInlineComponentArray<UActorComponent*> Components;
            CDO->GetComponents(Components);
            for (UActorComponent* Component : Components)
            {
                if (!Component || Component->GetOuter() != CDO)
                {
                    continue;
                }
                const FName VariableName = FindVariableNameForComponent(GenClass, CDO, Component);
                const FName DisplayName = VariableName.IsNone() ? Component->GetFName() : VariableName;
                if (Seen.Contains(DisplayName))
                {
                    continue;
                }
                Seen.Add(DisplayName);

                TSharedPtr<FJsonObject> Entry = MakeShared<FJsonObject>();
                Entry->SetStringField(TEXT("name"), DisplayName.ToString());
                Entry->SetStringField(TEXT("object_name"), Component->GetName());
                Entry->SetStringField(TEXT("class"), Component->GetClass()->GetPathName());
                Entry->SetBoolField(TEXT("inherited"), true);
                Entry->SetStringField(TEXT("origin"), OriginToString(EOrigin::Native));
                if (NativeClass)
                {
                    Entry->SetStringField(TEXT("owner_class"), NativeClass->GetPathName());
                }
                OutEntries.Add(MakeShared<FJsonValueObject>(Entry));
            }
        }
    }
}
