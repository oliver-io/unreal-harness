// bp_set_component_property dry_run — MCPBlueprintComponentTemplates::PreviewPropertyWrite.
// Satellite of MCPBlueprintComponentTemplates.cpp (which resolves a component name to the
// template that holds its defaults for a Blueprint); this file answers "what would the
// write do" without doing it.
//
// Engine references (UE 5.7), read before writing this file:
//   - CoreUObject/Public/UObject/UObjectGlobals.h — DuplicateObject(T const*, UObject* Outer, FName):
//     a deep copy; subobjects that live INSIDE the source are copied with it, references to
//     objects outside it (assets) are kept as they are.
//   - CoreUObject/Public/UObject/UnrealType.h — FProperty::ExportTextItem_Direct(FString&,
//     const void* PropertyValue, const void* DefaultValue, UObject* Parent, int32 PortFlags).
//   - Private/Commands/MCPCommonUtils.cpp — FMCPCommonUtils::SetObjectPropertyByPath: the
//     path walk mirrored here (FindPropertyByName per segment; struct → descend into the
//     value, object reference → descend into the referenced object).

#include "Commands/MCPBlueprintComponentTemplates.h"
#include "Commands/MCPCommonUtils.h"

#include "Components/ActorComponent.h"
#include "Engine/Blueprint.h"
#include "UObject/Package.h"
#include "UObject/UnrealType.h"

namespace
{
    /**
     * Walk `DottedPath` from `Root` exactly as SetObjectPropertyByPath does and export
     * the leaf's value as text. bOutLeavesRoot is set when a segment descends into an
     * object that is not inside Root (so a write through this path would land outside it).
     */
    bool ReadPropertyTextByPath(UObject* Root, const FString& DottedPath, FString& OutText, bool& bOutLeavesRoot, FString& OutError)
    {
        bOutLeavesRoot = false;
        OutText.Reset();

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

        Leaf->ExportTextItem_Direct(OutText, Leaf->ContainerPtrToValuePtr<void>(ContainerPtr), nullptr, OwnerObject, PPF_None);
        return true;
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

        // Validate the path on the real template first (reading changes nothing), and
        // find out whether it stays inside the template.
        FString Unused;
        bool bLeavesTemplate = false;
        if (!ReadPropertyTextByPath(Effective, DottedPath, Unused, bLeavesTemplate, OutError))
        {
            return false;
        }
        if (bLeavesTemplate)
        {
            OutError = FString::Printf(
                TEXT("'%s' descends into an object that is not part of the component template (a referenced asset or another object). Setting it changes THAT object, not this Blueprint's component defaults, and it cannot be previewed without changing it"),
                *DottedPath);
            return false;
        }

        // The write itself, on a throwaway copy. The copy lives in the transient package,
        // is referenced by nothing, and is marked as garbage before returning.
        UActorComponent* Scratch = DuplicateObject<UActorComponent>(Effective, GetTransientPackage());
        if (!Scratch)
        {
            OutError = TEXT("the component template could not be duplicated for the preview");
            return false;
        }

        bool bOk = ReadPropertyTextByPath(Scratch, DottedPath, OutPreview.Before, bLeavesTemplate, OutError);
        if (bOk && bLeavesTemplate)
        {
            // Cannot happen after the check above (objects inside the template are copied
            // with it) — but never write through a path that leaves the copy.
            OutError = TEXT("the preview copy still references an object outside itself on this path");
            bOk = false;
        }
        if (bOk)
        {
            bOk = FMCPCommonUtils::SetObjectPropertyByPath(Scratch, DottedPath, Value, OutError);
        }
        if (bOk)
        {
            bool bUnusedLeaves = false;
            bOk = ReadPropertyTextByPath(Scratch, DottedPath, OutPreview.After, bUnusedLeaves, OutError);
        }
        if (bOk)
        {
            OutPreview.bWouldChange = !OutPreview.Before.Equals(OutPreview.After, ESearchCase::CaseSensitive);
        }

        Scratch->MarkAsGarbage();
        return bOk;
    }
}
