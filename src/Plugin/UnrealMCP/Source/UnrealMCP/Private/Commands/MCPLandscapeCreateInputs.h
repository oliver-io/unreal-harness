#pragma once

// Private to the landscape command files: the input readers and the layout resolver of
// `landscape_create_from_heightmap`, implemented in MCPLandscapeCommands_CreateInputs.cpp.

#include "CoreMinimal.h"
#include "Dom/JsonObject.h"
#include "Commands/MCPCommonUtils.h"

#if WITH_EDITOR

/** A structured refusal, turned into the standard error response by the handler. */
struct FLandscapeCreateError
{
	FString Message;
	EMCPErrorCode Code = EMCPErrorCode::InvalidArgument;
	FString Hint;

	TSharedPtr<FJsonObject> ToResponse() const { return FMCPCommonUtils::CreateErrorResponse(Message, Code, Hint); }
};

/** {x,y,z} object (doubles). Absent → Default. Present but malformed → error. */
bool LandscapeCreateReadVec(const TSharedPtr<FJsonObject>& Params, const TCHAR* Field, const FVector& Default,
	FVector& Out, FLandscapeCreateError& Err);

/** {pitch,yaw,roll} object (doubles). Absent → zero. */
bool LandscapeCreateReadRot(const TSharedPtr<FJsonObject>& Params, const TCHAR* Field, FRotator& Out, FLandscapeCreateError& Err);

/**
 * A grid of Expected samples of BytesPerSample (1 = uint8, 2 = uint16 little-endian), from exactly one of
 * `PathField` (absolute path to a raw row-major file of exactly Expected * BytesPerSample bytes) or
 * `InlineField` (a JSON array of Expected integers, at most 257*257). Neither present: Out stays empty;
 * that is an error only when bRequired.
 */
bool LandscapeCreateLoadGrid(const TSharedPtr<FJsonObject>& Params, const FString& Where, const TCHAR* PathField,
	const TCHAR* InlineField, int64 Expected, int32 BytesPerSample, bool bRequired, TArray<uint32>& Out, FString& OutSource,
	FLandscapeCreateError& Err);

/**
 * Component layout for a Width x Height vertex grid. Given values (> 0) are validated; an omitted one is searched
 * the engine's way for an EXACT fit. A grid that fits no layout is refused with the smallest padded size as the hint.
 */
bool LandscapeCreateResolveLayout(int32 Width, int32 Height, int32 GivenQuads, int32 GivenSections, int32 MaxComponents,
	int32& OutQuads, int32& OutSections, FLandscapeCreateError& Err);

#endif // WITH_EDITOR
