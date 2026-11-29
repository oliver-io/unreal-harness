// bp_set_component_property dry_run — MCPBlueprintComponentTemplates::PreviewPropertyWrite.
// Satellite of MCPBlueprintComponentTemplates.cpp (which resolves a component name to the
// template that holds its defaults for a Blueprint); this file answers "what would the
// write do" without doing it.
//
// GAP-103: the preview constructs NO UObject. It used to DuplicateObject the effective
// template into the transient package, which crashed the editor for a child's override
// template: StaticDuplicateObjectEx copies the source's object flags (FlagMask defaults to
// RF_AllFlags), so the copy carried RF_InheritableComponentTemplate while its outer was the
// transient package, and FDeferredObjInitializationHelper::DeferObjectInitializerIfNeeded
// did Cast<UClass>(TargetObj->GetOuter())->GetSuperClass() on that null cast. Now only the
// LEAF PROPERTY'S VALUE is copied into a scratch buffer and the write is applied to it.
//
// Engine references (UE 5.7), read before writing this file:
//   - CoreUObject/Private/Blueprint/BlueprintSupport.cpp:2977-2983 — the RF_InheritableComponentTemplate
//     branch that dereferences Cast<UClass>(GetOuter()) (DEFERRED_DEPENDENCY_CHECK compiles
//     to nothing, :526).
//   - CoreUObject/Private/UObject/UObjectGlobals.cpp:3150-3186 — StaticDuplicateObjectEx: the
//     duplicate's SetFlags = the source's flags masked by FlagMask.
//   - CoreUObject/Public/UObject/UnrealType.h — FDefaultConstructedPropertyElement (Malloc
//     GetSize()/GetMinAlignment() + InitializeValue; DestroyValue + Free on release),
//     FProperty::CopyCompleteValue(Dest, Src) (all ArrayDim elements),
//     FProperty::ExportTextItem_Direct(FString&, const void* PropertyValue, const void*
//     DefaultValue, UObject* Parent, int32 PortFlags).
//   - JsonUtilities/Public/JsonObjectConverter.h — JsonValueToUProperty(JsonValue, Property,
//     void* OutValue, CheckFlags, SkipFlags).
//   - Private/Commands/MCPCommonUtils.cpp — FMCPCommonUtils::SetObjectPropertyByPath: the
//     path walk mirrored here (FindPropertyByName per segment; struct → descend into the
//     value, object reference → descend into the referenced object) and its leaf dispatch
//     (object container → SetObjectProperty's per-type conversion, now
//     SetPropertyValueFromJson; struct container → JsonValueToUProperty).
//   - Engine/Private/InheritableComponentHandler.cpp — CreateOverridenComponentTemplate: the
//     override is NewObject'd in the handler's outer (the child's generated class) named after
//     FindBestArchetype's result (the nearest ancestor override, else the original template —
//     the same object USCS_Node::GetActualComponentTemplate returns for a child without its own
//     override), prefixed `ICH-` when it overrides the parent's DefaultSceneRoot node.

#include "Commands/MCPBlueprintComponentTemplates.h"
#include "Commands/MCPCommonUtils.h"

#include "Components/ActorComponent.h"
#include "Engine/Blueprint.h"
#include "Engine/BlueprintGeneratedClass.h"
#include "Engine/SCS_Node.h"
#include "Engine/SimpleConstructionScript.h"
#include "JsonObjectConverter.h"
#include "UObject/UnrealType.h"

namespace
{
    /** Where a dotted path lands: the leaf property and the address of its value. */
    struct FLeafRef
    {
        FProperty* Leaf = nullptr;
        /** The leaf's value (element 0) inside the real object/struct — read only. */
        void* ValuePtr = nullptr;
        /** The object whose memory holds the value (Root, or an object the path descended into). */
        UObject* OwnerObject = nullptr;
        /** The leaf's container is that object (true) or a struct value inside it (false). */
        bool bContainerIsObject = true;
    };

    /**
     * Walk `DottedPath` from `Root` exactly as SetObjectPropertyByPath does and return the
     * leaf. Reads only. bOutLeavesRoot is set when a segment descends into an object that
     * is not inside Root (so a write through this path would land outside it).
     */
    bool ResolveLeafByPath(UObject* Root, const FString& DottedPath, FLeafRef& Out, bool& bOutLeavesRoot, FString& OutError)
    {
        bOutLeavesRoot = false;
        Out = FLeafRef();

        TArray<FString> Segments;
        DottedPath.ParseIntoArray(Segments, TEXT("."), /*CullEmpty=*/true);
        if (!Root || Segments.Num() == 0)
        {
            OutError = TEXT("Empty property path");
            return false;
        }

        void* ContainerPtr = static_cast<void*>(Root);
        UStruct* CurrentStruct = Root->GetClass();
        UObject* OwnerObject = Root;
        bool bContainerIsObject = true;

        for (int32 Index = 0; Index < Segments.Num() - 1; ++Index)
        {
            FProperty* Prop = CurrentStruct->FindPropertyByName(FName(*Segments[Index]));
            if (!Prop)
            {
                OutError = FString::Printf(TEXT("Path segment '%s' not found on %s"), *Segments[Index], *CurrentStruct->GetName());
                return false;
            }
            if (FStructProperty* StructProp = CastField<FStructProperty>(Prop))
            {
                ContainerPtr = StructProp->ContainerPtrToValuePtr<void>(ContainerPtr);
                CurrentStruct = StructProp->Struct;
                bContainerIsObject = false;
            }
            else if (FObjectPropertyBase* ObjProp = CastField<FObjectPropertyBase>(Prop))
            {
                UObject* Sub = ObjProp->GetObjectPropertyValue(ObjProp->ContainerPtrToValuePtr<void>(ContainerPtr));
                if (!Sub)
                {
                    OutError = FString::Printf(TEXT("Path segment '%s' is a null object reference — cannot descend"), *Segments[Index]);
                    return false;
                }
                if (!Sub->IsIn(Root))
                {
                    bOutLeavesRoot = true;
                }
                OwnerObject = Sub;
                ContainerPtr = static_cast<void*>(Sub);
                CurrentStruct = Sub->GetClass();
                bContainerIsObject = true;
            }
            else
            {
                OutError = FString::Printf(TEXT("Path segment '%s' (%s) is neither a struct nor an object — cannot descend"), *Segments[Index], *Prop->GetCPPType());
                return false;
            }
        }

        FProperty* Leaf = CurrentStruct->FindPropertyByName(FName(*Segments.Last()));
        if (!Leaf)
        {
            OutError = Segments.Num() == 1
                ? FString::Printf(TEXT("Property not found: %s"), *Segments.Last())
                : FString::Printf(TEXT("Leaf property '%s' not found on %s"), *Segments.Last(), *CurrentStruct->GetName());
            return false;
        }

        Out.Leaf = Leaf;
        Out.ValuePtr = Leaf->ContainerPtrToValuePtr<void>(ContainerPtr);
        Out.OwnerObject = OwnerObject;
        Out.bContainerIsObject = bContainerIsObject;
        return true;
    }

    /** The value at ValuePtr as Unreal export text (same Parent for before and after, so they compare). */
    FString ExportValueText(const FLeafRef& Ref, const void* ValuePtr)
    {
        FString Text;
        Ref.Leaf->ExportTextItem_Direct(Text, ValuePtr, nullptr, Ref.OwnerObject, PPF_None);
        return Text;
    }
}

namespace MCPBlueprintComponentTemplates
{
    bool PreviewPropertyWrite(
        UBlueprint* Blueprint,
        const FResolved& Resolved,
        const FString& DottedPath,
        const TSharedPtr<FJsonValue>& Value,
        FWritePreview& OutPreview,
        FString& OutError)
    {
        OutPreview = FWritePreview();

        // Read-only: the child's override when one exists, else the inherited template.
        UActorComponent* Effective = GetEffectiveTemplate(Blueprint, Resolved);
        if (!Effective)
        {
            OutError = TEXT("the component has no template object to read (compile the Blueprint and its parent, then retry)");
            return false;
        }
        OutPreview.EffectiveTemplatePath = Effective->GetPathName();
        OutPreview.bHasOverride = HasOverride(Blueprint, Resolved);
        OutPreview.bWouldCreateOverride = Resolved.Origin == EOrigin::InheritedBlueprint && !OutPreview.bHasOverride;
        OutPreview.WriteTemplatePath = OutPreview.EffectiveTemplatePath;
        if (OutPreview.bWouldCreateOverride)
        {
            // GAP-110: the source template belongs to an ancestor; the write lands on a new
            // override in THIS Blueprint's generated class (AcquireEditableTemplate).
            OutPreview.WriteTemplatePath.Reset();
            if (const UBlueprintGeneratedClass* BPGC = Cast<UBlueprintGeneratedClass>(Blueprint->GeneratedClass))
            {
                FString OverrideName = Effective->GetName();
                const USimpleConstructionScript* NodeSCS = Resolved.Node ? Resolved.Node->GetSCS() : nullptr;
                const USCS_Node* RootNode = NodeSCS ? NodeSCS->GetDefaultSceneRootNode() : nullptr;
                if (RootNode && RootNode == Resolved.Node && RootNode->ComponentTemplate == Effective)
                {
                    // UInheritableComponentHandler::SCSDefaultSceneRootOverrideNamePrefix is
                    // private; its value is "ICH-" (InheritableComponentHandler.cpp:19).
                    OverrideName = TEXT("ICH-") + OverrideName;
                }
                OutPreview.WriteTemplatePath = BPGC->GetPathName() + TEXT(":") + OverrideName;
            }
        }

        // Validate the path on the real template (reading changes nothing) and find out
        // whether it stays inside the template.
        FLeafRef Ref;
        bool bLeavesTemplate = false;
        if (!ResolveLeafByPath(Effective, DottedPath, Ref, bLeavesTemplate, OutError))
        {
            OutPreview.bRejected = true;
            return false;
        }
        if (bLeavesTemplate)
        {
            OutError = FString::Printf(
                TEXT("'%s' descends into an object that is not part of the component template (a referenced asset or another object). Setting it changes THAT object, not this Blueprint's component defaults, and it cannot be previewed without changing it"),
                *DottedPath);
            return false;
        }

        OutPreview.Before = ExportValueText(Ref, Ref.ValuePtr);

        // The write itself, on a scratch copy of the leaf's VALUE only — never on a copy of
        // the template object (GAP-103). The buffer is constructed, copied, written,
        // exported, then destroyed and freed when Scratch goes out of scope.
        FDefaultConstructedPropertyElement Scratch(Ref.Leaf);
        void* ScratchPtr = Scratch.GetObjAddress();
        Ref.Leaf->CopyCompleteValue(ScratchPtr, Ref.ValuePtr);

        // Same leaf dispatch as SetObjectPropertyByPath: a leaf whose container is an
        // object goes through SetObjectProperty's per-type conversion; a leaf inside a
        // struct value goes through FJsonObjectConverter.
        if (Ref.bContainerIsObject)
        {
            if (!FMCPCommonUtils::SetPropertyValueFromJson(Ref.Leaf, ScratchPtr, Ref.OwnerObject, Value, OutError))
            {
                OutPreview.bRejected = true;
                return false;
            }
        }
        else if (!FJsonObjectConverter::JsonValueToUProperty(Value, Ref.Leaf, ScratchPtr, 0, 0))
        {
            OutPreview.bRejected = true;
            OutError = FString::Printf(TEXT("Failed to convert value for '%s' (type=%s)"), *Ref.Leaf->GetName(), *Ref.Leaf->GetCPPType());
            return false;
        }

        OutPreview.After = ExportValueText(Ref, ScratchPtr);
        OutPreview.bWouldChange = !OutPreview.Before.Equals(OutPreview.After, ESearchCase::CaseSensitive);
        return true;
    }
}
