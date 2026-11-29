// pie_capture_from_pose — pose parsing, the per-PIE-session rig and the read-back of
// what the viewport actually drew. The command handler that uses these is in
// MCPAutomationCommands_PoseCapture.cpp, whose header carries the design notes and
// the engine facts (file:line) this code relies on.

#include "MCPPoseCapture_Internal.h"

#include "Camera/CameraActor.h"
#include "Camera/CameraComponent.h"
#include "Camera/CameraTypes.h"
#include "Camera/PlayerCameraManager.h"
#include "Engine/Engine.h"
#include "Engine/World.h"
#include "EngineUtils.h"
#include "GameFramework/Pawn.h"
#include "GameFramework/PlayerController.h"
#include "Math/RotationMatrix.h"

namespace MCPPoseCapture
{
	FRig& Rig()
	{
		static FRig Instance;
		return Instance;
	}

	FName RigCameraTag()
	{
		static const FName Tag(TEXT("MCPPoseCaptureCamera"));
		return Tag;
	}

	bool IsRigCamera(const AActor* Actor)
	{
		return Actor && Actor->ActorHasTag(RigCameraTag());
	}

	// ── Request parsing ─────────────────────────────────────────────────────

	bool ReadTriple(const TSharedPtr<FJsonObject>& Params, const TCHAR* Field,
		const TCHAR* Key0, const TCHAR* Key1, const TCHAR* Key2, double Out[3], FString& OutProblem)
	{
		TSharedPtr<FJsonValue> Value;
		if (Params.IsValid())
		{
			Value = Params->TryGetField(Field);
		}
		if (!Value.IsValid() || Value->Type == EJson::Null)
		{
			OutProblem = FString::Printf(TEXT("'%s' is missing"), Field);
			return false;
		}
		if (Value->Type == EJson::Object)
		{
			const TSharedPtr<FJsonObject> Obj = Value->AsObject();
			const TCHAR* Keys[3] = { Key0, Key1, Key2 };
			for (int32 Index = 0; Index < 3; ++Index)
			{
				if (!Obj.IsValid() || !Obj->TryGetNumberField(Keys[Index], Out[Index]))
				{
					OutProblem = FString::Printf(TEXT("'%s.%s' is missing or not a number"), Field, Keys[Index]);
					return false;
				}
			}
		}
		else if (Value->Type == EJson::Array)
		{
			const TArray<TSharedPtr<FJsonValue>>& Items = Value->AsArray();
			if (Items.Num() != 3)
			{
				OutProblem = FString::Printf(TEXT("'%s' has %d elements, expected 3"), Field, Items.Num());
				return false;
			}
			for (int32 Index = 0; Index < 3; ++Index)
			{
				if (!Items[Index].IsValid() || !Items[Index]->TryGetNumber(Out[Index]))
				{
					OutProblem = FString::Printf(TEXT("'%s[%d]' is not a number"), Field, Index);
					return false;
				}
			}
		}
		else
		{
			OutProblem = FString::Printf(TEXT("'%s' must be an object {%s,%s,%s} or a 3-number array"), Field, Key0, Key1, Key2);
			return false;
		}
		for (int32 Index = 0; Index < 3; ++Index)
		{
			if (!FMath::IsFinite(Out[Index]))
			{
				OutProblem = FString::Printf(TEXT("'%s' holds a non-finite number"), Field);
				return false;
			}
		}
		return true;
	}

	// ── JSON helpers ────────────────────────────────────────────────────────

	TSharedPtr<FJsonObject> VectorJson(const FVector& V)
	{
		TSharedPtr<FJsonObject> Obj = MakeShared<FJsonObject>();
		Obj->SetNumberField(TEXT("x"), V.X);
		Obj->SetNumberField(TEXT("y"), V.Y);
		Obj->SetNumberField(TEXT("z"), V.Z);
		return Obj;
	}

	TSharedPtr<FJsonObject> RotatorJson(const FRotator& R)
	{
		TSharedPtr<FJsonObject> Obj = MakeShared<FJsonObject>();
		Obj->SetNumberField(TEXT("pitch"), R.Pitch);
		Obj->SetNumberField(TEXT("yaw"), R.Yaw);
		Obj->SetNumberField(TEXT("roll"), R.Roll);
		return Obj;
	}

	TSharedPtr<FJsonObject> PoseJson(const FVector& Location, const FRotator& Rotation, bool bHasFov, double Fov)
	{
		TSharedPtr<FJsonObject> Obj = MakeShared<FJsonObject>();
		Obj->SetObjectField(TEXT("location"), VectorJson(Location));
		Obj->SetObjectField(TEXT("rotation"), RotatorJson(Rotation));
		if (bHasFov)
		{
			Obj->SetNumberField(TEXT("fov"), Fov);
		}
		return Obj;
	}

	// ── What was rendered ───────────────────────────────────────────────────

	double AngleBetweenDegrees(const FVector& A, const FVector& B)
	{
		const double Cosine = FMath::Clamp(FVector::DotProduct(A, B), -1.0, 1.0);
		return FMath::RadiansToDegrees(FMath::Acos(Cosine));
	}

	double RotationErrorDegrees(const FRotator& A, const FRotator& B)
	{
		// Direction vectors, not rotator components: exact near straight up/down,
		// where yaw and roll trade off against each other.
		const FRotationMatrix MatrixA(A);
		const FRotationMatrix MatrixB(B);
		return FMath::Max(
			AngleBetweenDegrees(MatrixA.GetUnitAxis(EAxis::X), MatrixB.GetUnitAxis(EAxis::X)),
			AngleBetweenDegrees(MatrixA.GetUnitAxis(EAxis::Z), MatrixB.GetUnitAxis(EAxis::Z)));
	}

	bool ReadRenderedView(const UWorld* World, const FVector& WantLocation, const FRotator& WantRotation, FRenderedView& Out, int32 FirstRecord)
	{
		if (!World || World->CachedViewInfoRenderedLastFrame.Num() <= FMath::Max(FirstRecord, 0))
		{
			return false;
		}
		const FRotationMatrix WantMatrix(WantRotation);
		const FVector WantForward = WantMatrix.GetUnitAxis(EAxis::X);
		const FVector WantUp = WantMatrix.GetUnitAxis(EAxis::Z);

		bool bFound = false;
		for (int32 Index = FMath::Max(FirstRecord, 0); Index < World->CachedViewInfoRenderedLastFrame.Num(); ++Index)
		{
			const FWorldCachedViewInfo& Info = World->CachedViewInfoRenderedLastFrame[Index];
			// View space: X = right, Y = up, Z = forward.
			const FVector Location = Info.ViewToWorld.GetOrigin();
			const FVector Forward = Info.ViewToWorld.GetUnitAxis(EAxis::Z);
			const FVector Up = Info.ViewToWorld.GetUnitAxis(EAxis::Y);

			FRenderedView Candidate;
			Candidate.Location = Location;
			Candidate.Rotation = FRotationMatrix::MakeFromXZ(Forward, Up).Rotator();
			Candidate.LocationError = FVector::Dist(Location, WantLocation);
			Candidate.RotationError = FMath::Max(AngleBetweenDegrees(Forward, WantForward), AngleBetweenDegrees(Up, WantUp));
			const double ProjectionScaleX = Info.ProjectionMatrix.M[0][0];
			if (Info.ProjectionMatrix.M[3][3] == 0.0 && ProjectionScaleX > 0.0)
			{
				Candidate.HorizontalFov = FMath::RadiansToDegrees(2.0 * FMath::Atan(1.0 / ProjectionScaleX));
			}

			if (!bFound ||
				Candidate.LocationError + Candidate.RotationError < Out.LocationError + Out.RotationError)
			{
				Out = Candidate;
				bFound = true;
			}
		}
		return bFound;
	}

	// ── Rig lifetime ────────────────────────────────────────────────────────

	AActor* ResolveRestoreTarget(const FRig& R)
	{
		APlayerController* PC = R.PC.Get();
		if (!PC)
		{
			return nullptr;
		}
		if (AActor* Target = R.GameViewTarget.Get())
		{
			return Target;
		}
		if (APawn* Pawn = PC->GetPawn())
		{
			return Pawn;
		}
		return PC; // what APlayerCameraManager::SetViewTarget(nullptr) falls back to
	}

	FString ReleaseRig(bool bHandViewBack)
	{
		FRig& R = Rig();
		if (R.TickEndHandle.IsValid())
		{
			FWorldDelegates::OnWorldTickEnd.Remove(R.TickEndHandle);
			R.TickEndHandle.Reset();
		}

		FString HandedTo;
		APlayerController* PC = R.PC.Get();
		if (bHandViewBack && PC && IsRigCamera(PC->GetViewTarget()))
		{
			if (AActor* Target = ResolveRestoreTarget(R))
			{
				PC->SetViewTargetWithBlend(Target, 0.0f);
				HandedTo = Target->GetName();
			}
		}

		if (UWorld* World = R.World.Get())
		{
			TArray<ACameraActor*> RigCameras;
			for (TActorIterator<ACameraActor> It(World); It; ++It)
			{
				if (IsRigCamera(*It))
				{
					RigCameras.Add(*It);
				}
			}
			for (ACameraActor* Camera : RigCameras)
			{
				Camera->Destroy();
			}
		}

		R.World.Reset();
		R.PC.Reset();
		R.Cam.Reset();
		R.GameViewTarget.Reset();
		R.GameViewTargetName.Reset();
		R.bHasGameViewTarget = false;
		R.EnforcedFrames = 0;
		R.ReassertedFrames = 0;
		R.LastGameViewTargetSeen.Reset();
		return HandedTo;
	}

	void EnforcePose(UWorld* TickedWorld)
	{
		FRig& R = Rig();
		APlayerController* PC = R.PC.Get();
		ACameraActor* Cam = R.Cam.Get();
		if (!PC || !Cam || TickedWorld != R.World.Get() || !PC->PlayerCameraManager)
		{
			return;
		}
		AActor* Current = PC->GetViewTarget();
		if (Current != Cam)
		{
			if (Current && !IsRigCamera(Current))
			{
				R.GameViewTarget = Current;
				R.GameViewTargetName = Current->GetName();
				R.bHasGameViewTarget = true;
				R.LastGameViewTargetSeen = R.GameViewTargetName;
			}
			++R.ReassertedFrames;
			PC->SetViewTargetWithBlend(Cam, 0.0f);
		}
		if (UCameraComponent* CamComp = Cam->GetCameraComponent())
		{
			FMinimalViewInfo View;
			CamComp->GetCameraView(0.0f, View);
			PC->PlayerCameraManager->SetCameraCachePOV(View);
			++R.EnforcedFrames;
		}
	}

	APlayerController* FindLocalPiePlayer(UWorld*& OutWorld, bool& bOutAnyPieWorld)
	{
		OutWorld = nullptr;
		bOutAnyPieWorld = false;
		if (!GEngine)
		{
			return nullptr;
		}
		for (const FWorldContext& Context : GEngine->GetWorldContexts())
		{
			UWorld* World = Context.World();
			if (Context.WorldType != EWorldType::PIE || !World)
			{
				continue;
			}
			bOutAnyPieWorld = true;
			for (FConstPlayerControllerIterator It = World->GetPlayerControllerIterator(); It; ++It)
			{
				APlayerController* PC = It->Get();
				if (PC && PC->IsLocalController())
				{
					OutWorld = World;
					return PC;
				}
			}
		}
		return nullptr;
	}
}
