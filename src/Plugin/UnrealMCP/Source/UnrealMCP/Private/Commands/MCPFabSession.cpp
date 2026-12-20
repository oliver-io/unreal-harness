// The owner's Fab session in this editor: is it live, and (only while a request is being built)
// its access token and Epic account id. Part of the fab_* commands — map in MCPFabCommands.cpp.
//
// Engine references (UE 5.7), read before writing this file:
//   - Plugins/Fab/Source/Fab/Private/FabAuthentication.cpp: Fab creates its own EOS platform
//     (IEOSSDKManager::CreatePlatform), logs in with EOS_LCT_AccountPortal (Fab.Login) or
//     EOS_LCT_PersistentAuth (when the Fab tab opens), and GetAuthToken() copies the logged-in
//     account's EOS user token (EOS_Auth_CopyUserAuthToken → AccessToken). The namespace is in the
//     module's Private folder and is not exported, so it cannot be linked from here.
//   - Plugins/Fab/Source/Fab/Private/FabBrowserApi.h/.cpp: UFabBrowserApi is a UCLASS whose
//     UFUNCTION GetAuthToken() returns UFabSettings::CustomAuthToken when that is set (and LOGS it —
//     so this file refuses before calling it when a custom token is configured), else
//     FabAuthentication::GetAuthToken(). Reflection reaches it without linking.
//   - Plugins/Fab/Source/Fab/Private/FabSettings.h: UFabSettings (config, CDO) — Environment
//     (EFabEnvironment: Prod, Gamedev, Test, CustomUrl) and CustomAuthToken.
//   - Plugins/Fab/Source/Fab/Private/Teds/FabMyFolderIntegration.cpp:45-76: the library request
//     needs the Epic account id; Fab keeps it private. Here it is the EOS account whose current
//     access token equals the one Fab hands out (EOSShared IEOSSDKManager::GetActivePlatforms,
//     EOS_Auth_GetLoggedInAccountByIndex, EOS_Auth_CopyUserAuthToken).
//
// The token is never logged, returned or written. It lives in FSession::Token only between
// Resolve(..., true) and the caller's ScrubString.

#include "MCPFab_Internal.h"

#include "IEOSSDKManager.h"
#include "eos_auth.h"
#include "eos_sdk.h"
#include "UObject/Class.h"
#include "UObject/UnrealType.h"

namespace MCPFab
{
    void ScrubString(FString& S)
    {
        auto& Chars = S.GetCharArray();
        if (Chars.Num() > 0)
        {
            FMemory::Memzero(Chars.GetData(), Chars.Num() * sizeof(TCHAR));
        }
        S.Empty();
    }

    namespace
    {
        UClass* FabClass(const TCHAR* Name)
        {
            return FindObject<UClass>(nullptr, *FString::Printf(TEXT("/Script/Fab.%s"), Name));
        }

        /** Environment == Prod and CustomAuthToken empty, read off the settings CDO. */
        void ReadSettings(FSession& Out)
        {
            UClass* SettingsClass = FabClass(TEXT("FabSettings"));
            UObject* Cdo = SettingsClass ? SettingsClass->GetDefaultObject() : nullptr;
            if (!Cdo)
            {
                return;
            }
            if (const FStrProperty* TokenProp = FindFProperty<FStrProperty>(SettingsClass, TEXT("CustomAuthToken")))
            {
                FString Value = TokenProp->GetPropertyValue_InContainer(Cdo);
                Out.bCustomToken = !Value.IsEmpty();
                ScrubString(Value);
            }
            // EFabEnvironment (FabSettings.h:12-18): Prod is the value named "Prod".
            const auto ProdValue = [](const UEnum* Enum) -> int64
            {
                if (!Enum)
                {
                    return INDEX_NONE;
                }
                const int64 Short = Enum->GetValueByNameString(TEXT("Prod"));
                return Short != INDEX_NONE ? Short : Enum->GetValueByNameString(TEXT("EFabEnvironment::Prod"));
            };
            const FProperty* EnvProp = SettingsClass->FindPropertyByName(TEXT("Environment"));
            if (const FEnumProperty* EnumProp = CastField<FEnumProperty>(EnvProp))
            {
                const int64 Value = EnumProp->GetUnderlyingProperty()->GetSignedIntPropertyValue(
                    EnumProp->ContainerPtrToValuePtr<void>(Cdo));
                const int64 Prod = ProdValue(EnumProp->GetEnum());
                Out.bProdEnvironment = (Prod != INDEX_NONE && Value == Prod);
            }
            else if (const FByteProperty* ByteProp = CastField<FByteProperty>(EnvProp))
            {
                const int64 Value = ByteProp->GetPropertyValue_InContainer(Cdo);
                const int64 Prod = ProdValue(ByteProp->Enum);
                Out.bProdEnvironment = (Prod != INDEX_NONE && Value == Prod);
            }
        }

        /** UFabBrowserApi::GetAuthToken() through reflection. Empty when Fab has no session. */
        FString FabAuthToken()
        {
            UClass* ApiClass = FabClass(TEXT("FabBrowserApi"));
            if (!ApiClass)
            {
                return FString();
            }
            // GetAuthToken reads only module state (FabBrowserApi.cpp:374-384), so the class
            // default object is a valid receiver; nothing is created or kept.
            UObject* Api = ApiClass->GetDefaultObject();
            UFunction* Func = ApiClass->FindFunctionByName(TEXT("GetAuthToken"));
            const FStrProperty* Ret = Func ? CastField<FStrProperty>(Func->GetReturnProperty()) : nullptr;
            if (!Api || !Func || !Ret || Func->NumParms != 1)
            {
                return FString();
            }
            uint8* Parms = static_cast<uint8*>(FMemory_Alloca_Aligned(Func->ParmsSize, Func->GetMinAlignment()));
            Func->InitializeStruct(Parms);
            Api->ProcessEvent(Func, Parms);
            FString Token = Ret->GetPropertyValue_InContainer(Parms);
            // Scrub the copy inside the parameter block before it is destroyed.
            FString* InBlock = Ret->ContainerPtrToValuePtr<FString>(Parms);
            ScrubString(*InBlock);
            Func->DestroyStruct(Parms);
            return Token;
        }
    }

    void Resolve(FSession& Out, bool bWantToken)
    {
        Out = FSession();
        Out.bFabLoaded = FabClass(TEXT("FabBrowserApi")) != nullptr && FabClass(TEXT("FabSettings")) != nullptr;
        if (!Out.bFabLoaded)
        {
            Out.Reason = TEXT("The engine's Fab plugin is not loaded in this editor.");
            return;
        }
        ReadSettings(Out);
        if (Out.bCustomToken)
        {
            Out.Reason = TEXT("Fab settings carry a custom auth token; the fab tools use only a login the owner made.");
            return;
        }
        if (!Out.bProdEnvironment)
        {
            Out.Reason = TEXT("Fab settings point at a non-production environment; the fab tools talk to www.fab.com only.");
            return;
        }

        IEOSSDKManager* Manager = IEOSSDKManager::Get();
        if (!Manager || !Manager->IsInitialized())
        {
            Out.Reason = TEXT("The EOS SDK is not initialised in this editor, so Fab cannot hold a session.");
            return;
        }

        // Every logged-in Epic account on every EOS platform in this process (Fab's is one of them).
        struct FCandidate { EOS_HAuth Auth; EOS_EpicAccountId Account; };
        TArray<FCandidate> Candidates;
        for (const IEOSPlatformHandlePtr& Platform : Manager->GetActivePlatforms())
        {
            if (!Platform.IsValid())
            {
                continue;
            }
            const EOS_HPlatform Handle = *Platform;
            EOS_HAuth Auth = Handle ? EOS_Platform_GetAuthInterface(Handle) : nullptr;
            if (!Auth)
            {
                continue;
            }
            const int32_t Count = EOS_Auth_GetLoggedInAccountsCount(Auth);
            for (int32_t Index = 0; Index < Count; ++Index)
            {
                Candidates.Add({ Auth, EOS_Auth_GetLoggedInAccountByIndex(Auth, Index) });
            }
        }
        Out.EosAccounts = Candidates.Num();
        if (Candidates.Num() == 0)
        {
            Out.Reason = TEXT("No Fab session: nobody is signed in to Fab in this editor. The owner runs Fab.Login in the editor console and completes the sign-in in the browser.");
            return;
        }

        FString Token = FabAuthToken();
        if (Token.IsEmpty())
        {
            Out.Reason = TEXT("No Fab session: Fab returned no token. The owner runs Fab.Login in the editor console and completes the sign-in in the browser.");
            return;
        }

        // The account whose current token is Fab's. (FabAuthentication.cpp:372/419 turns the EOS
        // token into an FString the same way: FString(UserAuthToken->AccessToken).)
        for (const FCandidate& C : Candidates)
        {
            EOS_Auth_CopyUserAuthTokenOptions Options = {};
            Options.ApiVersion = EOS_AUTH_COPYUSERAUTHTOKEN_API_LATEST;
            EOS_Auth_Token* Copy = nullptr;
            if (EOS_Auth_CopyUserAuthToken(C.Auth, &Options, C.Account, &Copy) != EOS_EResult::EOS_Success || !Copy)
            {
                continue;
            }
            FString Candidate = Copy->AccessToken ? FString(Copy->AccessToken) : FString();
            const bool bMatch = !Candidate.IsEmpty() && Candidate.Equals(Token, ESearchCase::CaseSensitive);
            ScrubString(Candidate);
            if (bMatch)
            {
                char Buffer[EOS_EPICACCOUNTID_MAX_LENGTH + 1] = {};
                int32_t Length = sizeof(Buffer);
                if (EOS_EpicAccountId_ToString(Copy->AccountId, Buffer, &Length) == EOS_EResult::EOS_Success)
                {
                    Out.AccountId = FString(Buffer);
                }
                Out.ExpiresInSeconds = Copy->ExpiresIn;
            }
            EOS_Auth_Token_Release(Copy);
            if (bMatch)
            {
                break;
            }
        }

        if (Out.AccountId.IsEmpty())
        {
            ScrubString(Token);
            Out.Reason = TEXT("Fab returned a token that matches no signed-in Epic account in this editor; ask the owner to run Fab.Login again.");
            return;
        }
        Out.bLoggedIn = true;
        if (bWantToken)
        {
            Out.Token = MoveTemp(Token);
        }
        else
        {
            ScrubString(Token);
        }
    }
}
