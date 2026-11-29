// Satellite of MCPEditorCommands.cpp — the asset_datatable_read handler.
// (Dispatch stays in FMCPEditorCommands::HandleCommand in the core file.)

#include "Commands/MCPEditorCommands.h"
#include "Commands/MCPCommonUtils.h"
#include "Engine/DataTable.h"
#include "UObject/UnrealType.h"

// asset_datatable_read — paginated per USAGE §1.6.
//
//   table_path        required
//   cursor / limit    page offset / size (default 0 / 200, limit 1..1000)
//   row_name_prefix   optional case-insensitive prefix filter on the row name
//   columns           optional projection: only these columns are emitted per
//                     row. An EMPTY array returns row names only (no fields) —
//                     the cheap way to enumerate a wide table's keys.
//
// Rows are sorted by row name (case-insensitive, then case-sensitive as the
// tie-break) so a cursor is stable across calls. `row_count` stays the table's
// TOTAL row count, as it was before pagination existed; `total_matched` is the
// count after the prefix filter and `returned_count` the size of this page.
TSharedPtr<FJsonObject> FMCPEditorCommands::HandleReadDataTable(
    const TSharedPtr<FJsonObject>& Params)
{
    FString TablePath;
    if (!Params->TryGetStringField(TEXT("table_path"), TablePath))
    {
        return FMCPCommonUtils::CreateErrorResponse(
            TEXT("Missing 'table_path'"),
            EMCPErrorCode::InvalidArgument,
            TEXT("`table_path` is required and must be the full asset path to a UDataTable, e.g. `/Game/Data/DT_Items`. Use asset_list with class_filter='DataTable' to discover data tables."));
    }

    int32 Cursor = 0;
    Params->TryGetNumberField(TEXT("cursor"), Cursor);
    if (Cursor < 0)
    {
        return FMCPCommonUtils::CreateErrorResponse(
            TEXT("'cursor' must be non-negative"),
            EMCPErrorCode::OutOfRange,
            TEXT("Pass the 'next_cursor' value from a previous response, or omit for the first page."));
    }

    int32 Limit = 200;
    Params->TryGetNumberField(TEXT("limit"), Limit);
    if (Limit <= 0 || Limit > 1000)
    {
        return FMCPCommonUtils::CreateErrorResponse(
            TEXT("'limit' must be between 1 and 1000"),
            EMCPErrorCode::OutOfRange,
            TEXT("Default limit is 200. For a wide table, shrink the page or pass `columns` to project only the fields you need."));
    }

    FString RowNamePrefix;
    Params->TryGetStringField(TEXT("row_name_prefix"), RowNamePrefix);

    UDataTable* Table = LoadObject<UDataTable>(nullptr, *TablePath);
    if (!Table)
    {
        return FMCPCommonUtils::CreateErrorResponse(
            FString::Printf(TEXT("DataTable not found: %s"), *TablePath),
            EMCPErrorCode::AssetNotFound,
            TEXT("`table_path` did not resolve to a UDataTable. Verify the path with asset_list (class_filter='DataTable'). Paths are case-sensitive and start with `/Game/`."));
    }

    const UScriptStruct* RowStruct = Table->GetRowStruct();
    if (!RowStruct)
    {
        return FMCPCommonUtils::CreateErrorResponse(
            TEXT("DataTable has no row struct"),
            EMCPErrorCode::InvalidArgument,
            TEXT("The DataTable's RowStruct is null — typically the table was created without a row struct or its row struct was deleted. Open the table in the editor and assign a valid row struct before reading."));
    }

    // Column definitions (always the full set — it is the schema, and small).
    TArray<FProperty*> AllProps;
    TArray<TSharedPtr<FJsonValue>> ColArr;
    for (TFieldIterator<FProperty> PropIt(RowStruct); PropIt; ++PropIt)
    {
        FProperty* Prop = *PropIt;
        AllProps.Add(Prop);
        TSharedPtr<FJsonObject> ColObj = MakeShared<FJsonObject>();
        ColObj->SetStringField(TEXT("name"), Prop->GetName());
        ColObj->SetStringField(TEXT("type"), Prop->GetCPPType());
        ColArr.Add(MakeShared<FJsonValueObject>(ColObj));
    }

    // Optional projection. Absent → every column; present → exactly those
    // (order as requested); empty → none (row names only).
    TArray<FProperty*> EmitProps = AllProps;
    const TArray<TSharedPtr<FJsonValue>>* ColumnsParam = nullptr;
    const bool bProjected = Params->TryGetArrayField(TEXT("columns"), ColumnsParam) && ColumnsParam;
    if (bProjected)
    {
        EmitProps.Reset();
        TArray<FString> Unknown;
        for (const TSharedPtr<FJsonValue>& Value : *ColumnsParam)
        {
            FString Wanted;
            if (!Value.IsValid() || !Value->TryGetString(Wanted) || Wanted.IsEmpty())
            {
                return FMCPCommonUtils::CreateErrorResponse(
                    TEXT("'columns' must be an array of non-empty column-name strings"),
                    EMCPErrorCode::InvalidArgument,
                    TEXT("Pass column names exactly as listed in the response's `columns[].name`, e.g. columns:[\"DisplayName\",\"Weight\"]. Pass [] for row names only."));
            }
            FProperty** Found = AllProps.FindByPredicate([&Wanted](const FProperty* P)
            {
                return P->GetName().Equals(Wanted, ESearchCase::IgnoreCase);
            });
            if (!Found)
            {
                Unknown.Add(Wanted);
            }
            else
            {
                EmitProps.AddUnique(*Found);
            }
        }
        if (Unknown.Num() > 0)
        {
            const int32 Shown = FMath::Min(AllProps.Num(), 40);
            TArray<FString> Known;
            for (int32 i = 0; i < Shown; ++i)
            {
                Known.Add(AllProps[i]->GetName());
            }
            FString KnownList = FString::Join(Known, TEXT(", "));
            if (AllProps.Num() > Shown)
            {
                KnownList += FString::Printf(TEXT(", ... (%d more)"), AllProps.Num() - Shown);
            }
            return FMCPCommonUtils::CreateErrorResponse(
                FString::Printf(TEXT("Unknown column(s) on row struct %s: %s"),
                    *RowStruct->GetName(), *FString::Join(Unknown, TEXT(", "))),
                EMCPErrorCode::InvalidArgument,
                FString::Printf(TEXT("Valid columns: %s. Call with columns:[] and limit:1 to list every column name cheaply."), *KnownList));
        }
    }

    // Collect + filter + sort the row names (cheap: names only, no export yet).
    const TMap<FName, uint8*>& RowMap = Table->GetRowMap();
    TArray<FString> RowNames;
    RowNames.Reserve(RowMap.Num());
    for (auto It = RowMap.CreateConstIterator(); It; ++It)
    {
        if (!It.Value())
        {
            continue;
        }
        FString Name = It.Key().ToString();
        if (!RowNamePrefix.IsEmpty() && !Name.StartsWith(RowNamePrefix, ESearchCase::IgnoreCase))
        {
            continue;
        }
        RowNames.Add(MoveTemp(Name));
    }
    RowNames.Sort([](const FString& A, const FString& B)
    {
        const int32 Insensitive = A.Compare(B, ESearchCase::IgnoreCase);
        return Insensitive != 0 ? Insensitive < 0 : A.Compare(B, ESearchCase::CaseSensitive) < 0;
    });

    const int32 TotalMatched = RowNames.Num();
    const int32 PageStart = FMath::Min(Cursor, TotalMatched);
    const int32 PageEnd = FMath::Min(PageStart + Limit, TotalMatched);

    // Export only the page.
    TArray<TSharedPtr<FJsonValue>> RowArr;
    RowArr.Reserve(PageEnd - PageStart);
    for (int32 Index = PageStart; Index < PageEnd; ++Index)
    {
        const FString& RowNameStr = RowNames[Index];
        const uint8* const* RowDataPtr = RowMap.Find(FName(*RowNameStr));
        const uint8* RowData = RowDataPtr ? *RowDataPtr : nullptr;
        if (!RowData)
        {
            continue;
        }

        TSharedPtr<FJsonObject> RowObj = MakeShared<FJsonObject>();
        RowObj->SetStringField(TEXT("row_name"), RowNameStr);

        if (EmitProps.Num() > 0)
        {
            TArray<TSharedPtr<FJsonValue>> FieldArr;
            FieldArr.Reserve(EmitProps.Num());
            for (FProperty* Prop : EmitProps)
            {
                TSharedPtr<FJsonObject> FieldObj = MakeShared<FJsonObject>();
                FieldObj->SetStringField(TEXT("name"), Prop->GetName());

                FString Value;
                const uint8* ValuePtr = RowData + Prop->GetOffset_ForInternal();
                Prop->ExportTextItem_Direct(Value, ValuePtr, nullptr, nullptr, PPF_None);
                FieldObj->SetStringField(TEXT("value"), Value);
                FieldArr.Add(MakeShared<FJsonValueObject>(FieldObj));
            }
            RowObj->SetArrayField(TEXT("fields"), FieldArr);
        }
        RowArr.Add(MakeShared<FJsonValueObject>(RowObj));
    }

    TSharedPtr<FJsonObject> Result = MakeShared<FJsonObject>();
    Result->SetStringField(TEXT("table_name"), Table->GetName());
    Result->SetStringField(TEXT("table_path"), Table->GetPathName());
    Result->SetStringField(TEXT("row_struct"), RowStruct->GetName());
    Result->SetArrayField(TEXT("columns"), ColArr);
    Result->SetArrayField(TEXT("rows"), RowArr);
    // Total rows in the table (unchanged meaning from the unpaginated tool).
    Result->SetNumberField(TEXT("row_count"), RowMap.Num());
    Result->SetNumberField(TEXT("total_matched"), TotalMatched);
    Result->SetNumberField(TEXT("returned_count"), RowArr.Num());
    Result->SetNumberField(TEXT("cursor"), Cursor);
    Result->SetNumberField(TEXT("limit"), Limit);
    if (PageEnd < TotalMatched)
    {
        Result->SetNumberField(TEXT("next_cursor"), PageEnd);
    }
    if (!RowNamePrefix.IsEmpty())
    {
        Result->SetStringField(TEXT("row_name_prefix"), RowNamePrefix);
    }
    if (bProjected)
    {
        TArray<TSharedPtr<FJsonValue>> Projected;
        for (const FProperty* Prop : EmitProps)
        {
            Projected.Add(MakeShared<FJsonValueString>(Prop->GetName()));
        }
        Result->SetArrayField(TEXT("projected_columns"), Projected);
    }
    Result->SetBoolField(TEXT("success"), true);
    return Result;
}
