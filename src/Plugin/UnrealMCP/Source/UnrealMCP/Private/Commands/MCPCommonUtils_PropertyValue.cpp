// FMCPCommonUtils::SetPropertyValueFromJson — the per-type JSON → property-value
// conversion behind SetObjectProperty / SetObjectPropertyByPath.
// Satellite of MCPCommonUtils.cpp (moved here verbatim from SetObjectProperty, GAP-103, so
// the conversion can also be applied to a scratch value that lives in no UObject — the
// bp_set_component_property dry run).
//
// Engine references (UE 5.7):
//   - CoreUObject/Public/UObject/UnrealType.h — FProperty::ImportText_Direct(const TCHAR*,
//     void* PropertyPtr, UObject* OwnerObject, int32 PortFlags, FOutputDevice*): writes the
//     value at PropertyPtr; OwnerObject only scopes object-name lookups. With PPF_None it
//     never instances subobjects (PropertyBaseObject.cpp ImportText_Internal only does that
//     under PPF_InstanceSubobjects).
//   - JsonUtilities/Public/JsonObjectConverter.h — JsonValueToUProperty(JsonValue, Property,
//     void* OutValue, ...): value-pointer based, no container.

#include "Commands/MCPCommonUtils.h"
#include "JsonObjectConverter.h"
#include "Dom/JsonObject.h"
#include "Dom/JsonValue.h"
#include "Serialization/JsonReader.h"
#include "Serialization/JsonSerializer.h"
#include "UObject/EnumProperty.h"
#include "UObject/PropertyOptional.h"
#include "UObject/TextProperty.h"
#include "UObject/UnrealType.h"

bool FMCPCommonUtils::SetPropertyValueFromJson(FProperty* Property, void* PropertyAddr, UObject* ImportParent,
                                     const TSharedPtr<FJsonValue>& Value, FString& OutErrorMessage)
{
    if (!Property || !PropertyAddr)
    {
        OutErrorMessage = TEXT("Invalid property or value address");
        return false;
    }
    if (!Value.IsValid())
    {
        OutErrorMessage = FString::Printf(TEXT("No value given for property %s"), *Property->GetName());
        return false;
    }
    const FString PropertyName = Property->GetName();

    // Handle different property types
    if (Property->IsA<FBoolProperty>())
    {
        ((FBoolProperty*)Property)->SetPropertyValue(PropertyAddr, Value->AsBool());
        return true;
    }
    else if (Property->IsA<FIntProperty>())
    {
        int32 IntValue = static_cast<int32>(Value->AsNumber());
        FIntProperty* IntProperty = CastField<FIntProperty>(Property);
        if (IntProperty)
        {
            IntProperty->SetPropertyValue(PropertyAddr, IntValue);
            return true;
        }
    }
    else if (Property->IsA<FFloatProperty>())
    {
        ((FFloatProperty*)Property)->SetPropertyValue(PropertyAddr, Value->AsNumber());
        return true;
    }
    else if (Property->IsA<FStrProperty>())
    {
        ((FStrProperty*)Property)->SetPropertyValue(PropertyAddr, Value->AsString());
        return true;
    }
    else if (FTextProperty* TextProp = CastField<FTextProperty>(Property))
    {
        // GAP-036: FText was previously unsupported, so widget_set_property could not
        // set a TextBlock's Text (or any FText UPROPERTY). Accept a plain JSON string
        // (the common case) — wrap it as a culture-invariant FText. A JSON object form
        // {"string": "..."} is also accepted for callers that pass it structured.
        FString TextStr;
        if (Value->Type == EJson::String)
        {
            TextStr = Value->AsString();
        }
        else if (Value->Type == EJson::Object)
        {
            const TSharedPtr<FJsonObject>* Obj = nullptr;
            if (Value->TryGetObject(Obj) && Obj && Obj->IsValid())
            {
                (*Obj)->TryGetStringField(TEXT("string"), TextStr);
            }
        }
        else
        {
            TextStr = Value->AsString();
        }
        TextProp->SetPropertyValue(PropertyAddr, FText::FromString(TextStr));
        return true;
    }
    else if (FNameProperty* NameProp = CastField<FNameProperty>(Property))
    {
        // GAP-072: FName was unsupported ("Unsupported property type: NameProperty"),
        // so bp_add_component.component_properties / bp_set_component_property /
        // widget_set_property / pcg_node_set_property could not write a socket name,
        // a collision profile name, a tag, or any other FName UPROPERTY.
        // A JSON string is the name; JSON null / "None" is NAME_None.
        if (Value->Type == EJson::Null)
        {
            NameProp->SetPropertyValue(PropertyAddr, NAME_None);
            return true;
        }
        if (Value->Type != EJson::String)
        {
            OutErrorMessage = FString::Printf(
                TEXT("Name property '%s' requires a JSON string (or null for None)"), *PropertyName);
            return false;
        }
        const FString NameStr = Value->AsString();
        if (NameStr.Len() >= NAME_SIZE)
        {
            OutErrorMessage = FString::Printf(
                TEXT("Name property '%s': value is %d characters, the FName limit is %d"),
                *PropertyName, NameStr.Len(), NAME_SIZE - 1);
            return false;
        }
        NameProp->SetPropertyValue(PropertyAddr, FName(*NameStr));
        return true;
    }
    else if (Property->IsA<FByteProperty>())
    {
        FByteProperty* ByteProp = CastField<FByteProperty>(Property);
        UEnum* EnumDef = ByteProp ? ByteProp->GetIntPropertyEnum() : nullptr;
        
        // If this is a TEnumAsByte property (has associated enum)
        if (EnumDef)
        {
            // Handle numeric value
            if (Value->Type == EJson::Number)
            {
                uint8 ByteValue = static_cast<uint8>(Value->AsNumber());
                ByteProp->SetPropertyValue(PropertyAddr, ByteValue);
                
                UE_LOG(LogUnrealMCP, Display, TEXT("Setting enum property %s to numeric value: %d"), 
                      *PropertyName, ByteValue);
                return true;
            }
            // Handle string enum value
            else if (Value->Type == EJson::String)
            {
                FString EnumValueName = Value->AsString();
                
                // Try to convert numeric string to number first
                if (EnumValueName.IsNumeric())
                {
                    uint8 ByteValue = FCString::Atoi(*EnumValueName);
                    ByteProp->SetPropertyValue(PropertyAddr, ByteValue);
                    
                    UE_LOG(LogUnrealMCP, Display, TEXT("Setting enum property %s to numeric string value: %s -> %d"), 
                          *PropertyName, *EnumValueName, ByteValue);
                    return true;
                }
                
                // Handle qualified enum names (e.g., "Player0" or "EAutoReceiveInput::Player0")
                if (EnumValueName.Contains(TEXT("::")))
                {
                    EnumValueName.Split(TEXT("::"), nullptr, &EnumValueName);
                }
                
                int64 EnumValue = EnumDef->GetValueByNameString(EnumValueName);
                if (EnumValue == INDEX_NONE)
                {
                    // Try with full name as fallback
                    EnumValue = EnumDef->GetValueByNameString(Value->AsString());
                }
                
                if (EnumValue != INDEX_NONE)
                {
                    ByteProp->SetPropertyValue(PropertyAddr, static_cast<uint8>(EnumValue));
                    
                    UE_LOG(LogUnrealMCP, Display, TEXT("Setting enum property %s to name value: %s -> %lld"), 
                          *PropertyName, *EnumValueName, EnumValue);
                    return true;
                }
                else
                {
                    // Log all possible enum values for debugging
                    UE_LOG(LogUnrealMCP, Warning, TEXT("Could not find enum value for '%s'. Available options:"), *EnumValueName);
                    for (int32 i = 0; i < EnumDef->NumEnums(); i++)
                    {
                        UE_LOG(LogUnrealMCP, Warning, TEXT("  - %s (value: %d)"), 
                               *EnumDef->GetNameStringByIndex(i), EnumDef->GetValueByIndex(i));
                    }
                    
                    OutErrorMessage = FString::Printf(TEXT("Could not find enum value for '%s'"), *EnumValueName);
                    return false;
                }
            }
        }
        else
        {
            // Regular byte property
            uint8 ByteValue = static_cast<uint8>(Value->AsNumber());
            ByteProp->SetPropertyValue(PropertyAddr, ByteValue);
            return true;
        }
    }
    else if (Property->IsA<FEnumProperty>())
    {
        FEnumProperty* EnumProp = CastField<FEnumProperty>(Property);
        UEnum* EnumDef = EnumProp ? EnumProp->GetEnum() : nullptr;
        FNumericProperty* UnderlyingNumericProp = EnumProp ? EnumProp->GetUnderlyingProperty() : nullptr;
        
        if (EnumDef && UnderlyingNumericProp)
        {
            // Handle numeric value
            if (Value->Type == EJson::Number)
            {
                int64 EnumValue = static_cast<int64>(Value->AsNumber());
                UnderlyingNumericProp->SetIntPropertyValue(PropertyAddr, EnumValue);
                
                UE_LOG(LogUnrealMCP, Display, TEXT("Setting enum property %s to numeric value: %lld"), 
                      *PropertyName, EnumValue);
                return true;
            }
            // Handle string enum value
            else if (Value->Type == EJson::String)
            {
                FString EnumValueName = Value->AsString();
                
                // Try to convert numeric string to number first
                if (EnumValueName.IsNumeric())
                {
                    int64 EnumValue = FCString::Atoi64(*EnumValueName);
                    UnderlyingNumericProp->SetIntPropertyValue(PropertyAddr, EnumValue);
                    
                    UE_LOG(LogUnrealMCP, Display, TEXT("Setting enum property %s to numeric string value: %s -> %lld"), 
                          *PropertyName, *EnumValueName, EnumValue);
                    return true;
                }
                
                // Handle qualified enum names
                if (EnumValueName.Contains(TEXT("::")))
                {
                    EnumValueName.Split(TEXT("::"), nullptr, &EnumValueName);
                }
                
                int64 EnumValue = EnumDef->GetValueByNameString(EnumValueName);
                if (EnumValue == INDEX_NONE)
                {
                    // Try with full name as fallback
                    EnumValue = EnumDef->GetValueByNameString(Value->AsString());
                }
                
                if (EnumValue != INDEX_NONE)
                {
                    UnderlyingNumericProp->SetIntPropertyValue(PropertyAddr, EnumValue);
                    
                    UE_LOG(LogUnrealMCP, Display, TEXT("Setting enum property %s to name value: %s -> %lld"), 
                          *PropertyName, *EnumValueName, EnumValue);
                    return true;
                }
                else
                {
                    // Log all possible enum values for debugging
                    UE_LOG(LogUnrealMCP, Warning, TEXT("Could not find enum value for '%s'. Available options:"), *EnumValueName);
                    for (int32 i = 0; i < EnumDef->NumEnums(); i++)
                    {
                        UE_LOG(LogUnrealMCP, Warning, TEXT("  - %s (value: %d)"), 
                               *EnumDef->GetNameStringByIndex(i), EnumDef->GetValueByIndex(i));
                    }
                    
                    OutErrorMessage = FString::Printf(TEXT("Could not find enum value for '%s'"), *EnumValueName);
                    return false;
                }
            }
        }
    }
    else if (FStructProperty* StructProp = CastField<FStructProperty>(Property))
    {
        // Generic struct support. Accepts either:
        //   - a JSON object, deserialised field-by-field (FSlateBrush, FAnchors,
        //     FMargin, FLinearColor, FVector2D, ...); object-reference members such
        //     as FSlateBrush.ResourceObject resolve from their string asset path, or
        //   - a UE export-text string ("(Left=0,Top=0,...)"), imported verbatim.
        // Only the fields present are written; omitted members keep their defaults.
        // A JSON object value (or a string carrying JSON — some bridge layers
        // stringify nested values) is deserialised field-by-field.
        const TSharedPtr<FJsonObject>* StructObj = nullptr;
        TSharedPtr<FJsonObject> ParsedObj;
        if (Value->TryGetObject(StructObj) && StructObj && StructObj->IsValid())
        {
            ParsedObj = *StructObj;
        }
        else if (Value->Type == EJson::String)
        {
            const FString Text = Value->AsString();
            const TSharedRef<TJsonReader<>> Reader = TJsonReaderFactory<>::Create(Text);
            if (FJsonSerializer::Deserialize(Reader, ParsedObj) && ParsedObj.IsValid())
            {
                // parsed as JSON object below
            }
            else
            {
                // Not JSON — treat as a UE export-text struct literal.
                if (StructProp->ImportText_Direct(*Text, PropertyAddr, ImportParent, PPF_None, nullptr) != nullptr)
                {
                    return true;
                }
                OutErrorMessage = FString::Printf(
                    TEXT("Failed to import struct '%s' (%s) from text: %s"),
                    *PropertyName, *StructProp->Struct->GetName(), *Text);
                return false;
            }
        }

        if (ParsedObj.IsValid())
        {
            if (FJsonObjectConverter::JsonObjectToUStruct(
                    ParsedObj.ToSharedRef(), StructProp->Struct, PropertyAddr, 0, 0))
            {
                return true;
            }
            OutErrorMessage = FString::Printf(
                TEXT("Failed to convert JSON object to struct '%s' (%s)"),
                *PropertyName, *StructProp->Struct->GetName());
            return false;
        }

        OutErrorMessage = FString::Printf(
            TEXT("Struct property '%s' (%s) requires a JSON object or UE export-text string"),
            *PropertyName, *StructProp->Struct->GetName());
        return false;
    }
    else if (FObjectPropertyBase* ObjProp = CastField<FObjectPropertyBase>(Property))
    {
        // GAP-064: object/class-reference properties — a component's StaticMesh, a
        // material, a mesh, or any UObject*/UClass*/soft-ref. These previously fell
        // through to the "Unsupported property type" bail, so a Blueprint component
        // template's mesh/material could be neither assigned nor cleared over MCP
        // (only actor_set_property, on placed instances, could). Mirror that handler's
        // resolution: FJsonObjectConverter::JsonValueToUProperty loads the asset/class
        // from its path string (ImportText) and validates class compatibility against
        // the property's PropertyClass/MetaClass. Then add an explicit clear path —
        // a JSON null / "" / "None" nulls the reference (ImportText alone won't clear
        // on an empty string). Covers FObjectProperty (incl. FClassProperty),
        // FSoftObjectProperty and FSoftClassProperty (all FObjectPropertyBase).
        const bool bClear =
            Value->Type == EJson::Null ||
            (Value->Type == EJson::String &&
                (Value->AsString().IsEmpty() || Value->AsString().Equals(TEXT("None"), ESearchCase::IgnoreCase)));
        if (bClear)
        {
            ObjProp->SetObjectPropertyValue(PropertyAddr, nullptr);
            return true;
        }

        FText FailReason;
        if (FJsonObjectConverter::JsonValueToUProperty(Value, Property, PropertyAddr, 0, 0, false, &FailReason))
        {
            return true;
        }
        OutErrorMessage = FString::Printf(
            TEXT("Failed to resolve object reference for property '%s' (%s): %s"),
            *PropertyName, *Property->GetCPPType(),
            FailReason.IsEmpty()
                ? TEXT("no asset/class at that path, or its class is incompatible with the property. Pass a full asset path (e.g. /Game/Path/Asset.Asset), a class path (…_C for a Blueprint class), or null/\"None\" to clear.")
                : *FailReason.ToString());
        return false;
    }
    else if (Property->IsA<FNumericProperty>() || Property->IsA<FArrayProperty>() ||
             Property->IsA<FSetProperty>() || Property->IsA<FMapProperty>() ||
             Property->IsA<FOptionalProperty>())
    {
        // GAP-072: the remaining value types the engine's JSON converter handles
        // natively and the branches above do not — the other numeric widths
        // (double, int8/16/64, uint16/32/64; int32, float and byte are handled
        // above), and the containers (TArray → JSON array, TSet → JSON array,
        // TMap → JSON object, TOptional → the inner value). Before this they all
        // hit the "Unsupported property type" bail; `double` in particular is the
        // type of every Blueprint-declared "Float" variable.
        // Containers are REPLACED wholesale by the value passed.
        FText FailReason;
        if (FJsonObjectConverter::JsonValueToUProperty(Value, Property, PropertyAddr, 0, 0, false, &FailReason))
        {
            return true;
        }
        OutErrorMessage = FString::Printf(
            TEXT("Failed to convert value for property '%s' (%s): %s"),
            *PropertyName, *Property->GetCPPType(),
            FailReason.IsEmpty()
                ? TEXT("the JSON value's shape does not match the property type (number for numerics, array for TArray/TSet, object for TMap)")
                : *FailReason.ToString());
        return false;
    }

    // Deliberately unsupported: delegates (single/multicast), interface
    // references, FFieldPath, and a byte/enum property handed a JSON value that is
    // neither a number nor a string. See docs/USAGE.md §2.1 "Property value types".
    OutErrorMessage = FString::Printf(TEXT("Unsupported property type: %s for property %s"),
                                    *Property->GetClass()->GetName(), *PropertyName);
    return false;
}
