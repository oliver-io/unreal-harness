#include "MCPPythonLibrary.h"

#include "Engine/Engine.h"
#include "Engine/EngineBaseTypes.h"
#include "Engine/World.h"
#include "GameFramework/Actor.h"

// Engine references (UE 5.7), read before writing this file:
//   - Runtime/Engine/Classes/Engine/Engine.h: `const TIndirectArray<FWorldContext>& GetWorldContexts() const`.
//   - Runtime/Engine/Classes/Engine/World.h: `ENetMode GetNetMode() const`,
//     `AActor* SpawnActor(UClass* Class, FVector const* Location, FRotator const* Rotation,
//      const FActorSpawnParameters& SpawnParameters)`.
//   - Plugins/Experimental/PythonScriptPlugin/.../PyGenUtil.cpp, IsScriptExposedFunction: a
//     BlueprintCallable UFUNCTION without BlueprintInternalUseOnly is exposed to Python — which is
//     why UGameplayStatics::BeginDeferredActorSpawnFromClass (InternalUseOnly) is NOT, and a script
//     had no spawn-into-world call of its own.

UWorld* UMCPPythonLibrary::GetPieWorld()
{
	if (!GEngine)
	{
		return nullptr;
	}
	for (const FWorldContext& Context : GEngine->GetWorldContexts())
	{
		UWorld* Candidate = Context.World();
		if (Context.WorldType != EWorldType::PIE || !Candidate)
		{
			continue;
		}
		// The world with authority; a client world of the same session is skipped.
		const ENetMode NetMode = Candidate->GetNetMode();
		if (NetMode == NM_Standalone || NetMode == NM_ListenServer || NetMode == NM_DedicatedServer)
		{
			return Candidate;
		}
	}
	return nullptr;
}

AActor* UMCPPythonLibrary::SpawnActorInPieWorld(TSubclassOf<AActor> ActorClass, FVector Location, FRotator Rotation)
{
	UWorld* World = GetPieWorld();
	UClass* Class = ActorClass.Get();
	if (!World || !Class || Class->HasAnyClassFlags(CLASS_Abstract))
	{
		return nullptr;
	}
	FActorSpawnParameters SpawnParams;
	SpawnParams.SpawnCollisionHandlingOverride = ESpawnActorCollisionHandlingMethod::AlwaysSpawn;
	return World->SpawnActor(Class, &Location, &Rotation, SpawnParams);
}
