// Satellite of MCPLandscapeCommands.cpp — the input readers and the component-layout
// resolver of `landscape_create_from_heightmap` (declared in MCPLandscapeCreateInputs.h,
// used by MCPLandscapeCommands_Create.cpp). Pure parameter handling: nothing here
// touches the world.

#include "MCPLandscapeCreateInputs.h"

#include "Misc/FileHelper.h"
#include "Misc/Paths.h"
#include "HAL/FileManager.h"

#if WITH_EDITOR
#include "LandscapeConfigHelper.h"

// Inline grids are for tests and small arrangements; real grids come from files.
static constexpr int64 LandscapeCreateMaxInlineSamples = 257LL * 257;

static bool LandscapeCreateFail(FLandscapeCreateError& Err, const FString& Message, const FString& Hint,
	EMCPErrorCode Code = EMCPErrorCode::InvalidArgument)
{
	Err.Message = Message;
	Err.Hint = Hint;
	Err.Code = Code;
	return false;
}

/** {x,y,z} object (doubles). Absent → Default. Present but malformed → error. */
bool LandscapeCreateReadVec(const TSharedPtr<FJsonObject>& Params, const TCHAR* Field, const FVector& Default,
	FVector& Out, FLandscapeCreateError& Err)
{
	Out = Default;
	if (!Params->HasField(Field))
	{
		return true;
	}
	const TSharedPtr<FJsonObject>* Obj = nullptr;
	double X = 0, Y = 0, Z = 0;
	if (!Params->TryGetObjectField(Field, Obj) || !Obj || !Obj->IsValid()
		|| !(*Obj)->TryGetNumberField(TEXT("x"), X) || !(*Obj)->TryGetNumberField(TEXT("y"), Y) || !(*Obj)->TryGetNumberField(TEXT("z"), Z))
	{
		return LandscapeCreateFail(Err, FString::Printf(TEXT("`%s` must be an object {x, y, z} of numbers"), Field),
			TEXT("Example: {\"x\": 0, \"y\": 0, \"z\": 0}."));
	}
	Out = FVector(X, Y, Z);
	return true;
}

/** {pitch,yaw,roll} object (doubles). Absent → zero. */
bool LandscapeCreateReadRot(const TSharedPtr<FJsonObject>& Params, const TCHAR* Field, FRotator& Out, FLandscapeCreateError& Err)
{
	Out = FRotator::ZeroRotator;
	if (!Params->HasField(Field))
	{
		return true;
	}
	const TSharedPtr<FJsonObject>* Obj = nullptr;
	double P = 0, Yw = 0, R = 0;
	if (!Params->TryGetObjectField(Field, Obj) || !Obj || !Obj->IsValid()
		|| !(*Obj)->TryGetNumberField(TEXT("pitch"), P) || !(*Obj)->TryGetNumberField(TEXT("yaw"), Yw) || !(*Obj)->TryGetNumberField(TEXT("roll"), R))
	{
		return LandscapeCreateFail(Err, FString::Printf(TEXT("`%s` must be an object {pitch, yaw, roll} of numbers"), Field),
			TEXT("Example: {\"pitch\": 0, \"yaw\": 0, \"roll\": 0}."));
	}
	Out = FRotator(P, Yw, R);
	return true;
}

/**
 * A grid of Expected samples of BytesPerSample (1 = uint8, 2 = uint16 little-endian), from exactly one of
 * `PathField` (absolute path to a raw row-major file of exactly Expected * BytesPerSample bytes) or
 * `InlineField` (a JSON array of Expected integers, at most LandscapeCreateMaxInlineSamples).
 * Neither present: Out stays empty; that is an error only when bRequired.
 */
bool LandscapeCreateLoadGrid(const TSharedPtr<FJsonObject>& Params, const FString& Where, const TCHAR* PathField,
	const TCHAR* InlineField, int64 Expected, int32 BytesPerSample, bool bRequired, TArray<uint32>& Out, FString& OutSource,
	FLandscapeCreateError& Err)
{
	Out.Reset();
	OutSource.Reset();
	const uint32 MaxValue = BytesPerSample == 2 ? 65535u : 255u;
	FString Path;
	const bool bHasPath = Params->TryGetStringField(PathField, Path) && !Path.IsEmpty();
	const TArray<TSharedPtr<FJsonValue>>* Inline = nullptr;
	const bool bHasInline = Params->TryGetArrayField(InlineField, Inline) && Inline;

	if (bHasPath && bHasInline)
	{
		return LandscapeCreateFail(Err, FString::Printf(TEXT("%s: give `%s` or `%s`, not both"), *Where, PathField, InlineField),
			TEXT("A file path is the normal form; an inline array is for small test grids."));
	}
	if (!bHasPath && !bHasInline)
	{
		if (bRequired)
		{
			return LandscapeCreateFail(Err, FString::Printf(TEXT("%s: `%s` (or `%s`) is required"), *Where, PathField, InlineField),
				FString::Printf(TEXT("`%s` is an absolute path to a raw row-major grid of width*height %s."), PathField,
					BytesPerSample == 2 ? TEXT("uint16 little-endian samples (.r16/.raw)") : TEXT("uint8 samples")));
		}
		return true;
	}

	if (bHasPath)
	{
		if (FPaths::IsRelative(Path))
		{
			return LandscapeCreateFail(Err, FString::Printf(TEXT("%s: `%s` must be an absolute path: %s"), *Where, PathField, *Path),
				TEXT("Relative paths would resolve against the editor's working directory; pass the full path."), EMCPErrorCode::InvalidPath);
		}
		const int64 Size = IFileManager::Get().FileSize(*Path);
		if (Size < 0)
		{
			return LandscapeCreateFail(Err, FString::Printf(TEXT("%s: file not found: %s"), *Where, *Path),
				TEXT("Check the path exists on the editor's machine."), EMCPErrorCode::InvalidPath);
		}
		if (Size != Expected * BytesPerSample)
		{
			return LandscapeCreateFail(Err,
				FString::Printf(TEXT("%s: %s has %lld bytes; width*height*%d = %lld expected"), *Where, *Path, Size, BytesPerSample, Expected * BytesPerSample),
				TEXT("The file must be a headerless row-major grid (row = constant y, x increasing) of exactly width*height samples."));
		}
		TArray<uint8> Bytes;
		if (!FFileHelper::LoadFileToArray(Bytes, *Path))
		{
			return LandscapeCreateFail(Err, FString::Printf(TEXT("%s: could not read %s"), *Where, *Path),
				TEXT("Check the file is readable by the editor process."), EMCPErrorCode::Internal);
		}
		Out.SetNumUninitialized((int32)Expected);
		for (int64 i = 0; i < Expected; ++i)
		{
			Out[(int32)i] = BytesPerSample == 2
				? (uint32)Bytes[(int32)(2 * i)] | ((uint32)Bytes[(int32)(2 * i + 1)] << 8)   // little-endian, independent of the host
				: (uint32)Bytes[(int32)i];
		}
		OutSource = Path;
		return true;
	}

	if (Expected > LandscapeCreateMaxInlineSamples)
	{
		return LandscapeCreateFail(Err,
			FString::Printf(TEXT("%s: an inline `%s` holds at most %lld samples; this grid has %lld"), *Where, InlineField, LandscapeCreateMaxInlineSamples, Expected),
			FString::Printf(TEXT("Write the grid to a raw file and pass `%s`."), PathField), EMCPErrorCode::OutOfRange);
	}
	if (Inline->Num() != Expected)
	{
		return LandscapeCreateFail(Err, FString::Printf(TEXT("%s: `%s` has %d samples; width*height = %lld expected"), *Where, InlineField, Inline->Num(), Expected),
			TEXT("Row-major: row = constant y, x increasing."));
	}
	Out.SetNumUninitialized(Inline->Num());
	for (int32 i = 0; i < Inline->Num(); ++i)
	{
		double V = 0;
		if (!(*Inline)[i].IsValid() || !(*Inline)[i]->TryGetNumber(V) || V < 0 || V > MaxValue || V != FMath::FloorToDouble(V))
		{
			return LandscapeCreateFail(Err, FString::Printf(TEXT("%s: `%s`[%d] is not an integer in 0..%u"), *Where, InlineField, i, MaxValue),
				TEXT("Samples are raw integers, not world heights."), EMCPErrorCode::OutOfRange);
		}
		Out[i] = (uint32)V;
	}
	OutSource = TEXT("inline");
	return true;
}

static bool LandscapeCreateIsValidSectionSize(int32 Quads)
{
	for (int32 V : FLandscapeConfig::SubsectionSizeQuadsValues) { if (V == Quads) return true; }
	return false;
}

static bool LandscapeCreateIsValidSectionCount(int32 Count)
{
	for (int32 V : FLandscapeConfig::NumSectionValues) { if (V == Count) return true; }
	return false;
}

/** The smallest padded grid (per valid layout) that would fit: "WxH with q quads x s sections", for the hint. */
static FString LandscapeCreatePaddingHint(int32 Width, int32 Height, int32 MaxComponents)
{
	FString Best;
	int64 BestSamples = MAX_int64;
	for (int32 Q : FLandscapeConfig::SubsectionSizeQuadsValues)
	{
		for (int32 S : FLandscapeConfig::NumSectionValues)
		{
			const int32 C = Q * S;
			const int32 Cx = FMath::DivideAndRoundUp(Width - 1, C);
			const int32 Cy = FMath::DivideAndRoundUp(Height - 1, C);
			if (Cx > MaxComponents || Cy > MaxComponents) continue;
			const int64 Samples = (int64)(Cx * C + 1) * (Cy * C + 1);
			if (Samples < BestSamples)
			{
				BestSamples = Samples;
				Best = FString::Printf(TEXT("%dx%d (quads_per_section %d, sections_per_component %d, %dx%d components)"), Cx * C + 1, Cy * C + 1, Q, S, Cx, Cy);
			}
		}
	}
	return Best;
}

/**
 * Component layout. Given values are validated; an omitted one is searched the engine's way
 * (FLandscapeImportHelper::ChooseBestComponentSizeForImport, LandscapeImportHelper.cpp:440-467: largest section size
 * first, 1 then 2 sections) for an EXACT fit. No implicit padding: a grid that fits no layout is refused.
 */
bool LandscapeCreateResolveLayout(int32 Width, int32 Height, int32 GivenQuads, int32 GivenSections, int32 MaxComponents,
	int32& OutQuads, int32& OutSections, FLandscapeCreateError& Err)
{
	if (GivenQuads > 0 && !LandscapeCreateIsValidSectionSize(GivenQuads))
	{
		return LandscapeCreateFail(Err, FString::Printf(TEXT("quads_per_section %d is not one of 7, 15, 31, 63, 127, 255"), GivenQuads),
			TEXT("FLandscapeConfig::SubsectionSizeQuadsValues (LandscapeConfigHelper.cpp:24)."));
	}
	if (GivenSections > 0 && !LandscapeCreateIsValidSectionCount(GivenSections))
	{
		return LandscapeCreateFail(Err, FString::Printf(TEXT("sections_per_component %d is not 1 or 2"), GivenSections),
			TEXT("FLandscapeConfig::NumSectionValues (LandscapeConfigHelper.cpp:23)."));
	}
	for (int32 Qi = UE_ARRAY_COUNT(FLandscapeConfig::SubsectionSizeQuadsValues) - 1; Qi >= 0; --Qi)
	{
		const int32 Q = FLandscapeConfig::SubsectionSizeQuadsValues[Qi];
		if (GivenQuads > 0 && Q != GivenQuads) continue;
		for (int32 S : FLandscapeConfig::NumSectionValues)
		{
			if (GivenSections > 0 && S != GivenSections) continue;
			const int32 C = Q * S;
			if ((Width - 1) % C == 0 && (Height - 1) % C == 0 && (Width - 1) / C <= MaxComponents && (Height - 1) / C <= MaxComponents)
			{
				OutQuads = Q;
				OutSections = S;
				return true;
			}
		}
	}
	const FString Pad = LandscapeCreatePaddingHint(Width, Height, MaxComponents);
	return LandscapeCreateFail(Err,
		FString::Printf(TEXT("A %dx%d vertex grid fits no landscape layout%s"), Width, Height,
			(GivenQuads > 0 || GivenSections > 0) ? TEXT(" with the given quads_per_section / sections_per_component") : TEXT("")),
		FString::Printf(TEXT("(width-1) and (height-1) must both be a multiple of quads_per_section*sections_per_component, with at most %d components per side (ULandscapeSettings::MaxComponents). Pad the grid; the smallest fit is %s."),
			MaxComponents, Pad.IsEmpty() ? TEXT("none (grid too large)") : *Pad));
}

#endif // WITH_EDITOR
