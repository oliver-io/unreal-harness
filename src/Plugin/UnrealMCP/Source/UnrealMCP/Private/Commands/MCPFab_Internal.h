#pragma once

// Shared declarations for the fab_* commands. Map: MCPFabCommands.cpp.

#include "CoreMinimal.h"
#include "Dom/JsonObject.h"
#include "Interfaces/IHttpRequest.h"

class FFabDownloadRequest;

namespace MCPFab
{
    // ── Session (MCPFabSession.cpp) ────────────────────────────────────────────

    /** What the session check found. Holds the token only inside Resolve's caller's scope. */
    struct FSession
    {
        bool bFabLoaded = false;         // the engine Fab plugin's classes are present
        bool bProdEnvironment = false;   // Fab settings point at production fab.com
        bool bCustomToken = false;       // Fab settings carry a hand-set token (refused)
        bool bLoggedIn = false;          // Fab's token found and matched to an EOS account
        int32 EosAccounts = 0;           // logged-in Epic accounts across EOS platforms
        double ExpiresInSeconds = -1.0;
        FString AccountId;               // Epic account id (used for the library URL only)
        FString Token;                   // scrubbed by ScrubString after use; never serialised
        FString Reason;                  // why not logged in / not usable
    };

    /**
     * Inspect Fab's session. bWantToken: copy the access token into Out.Token (the caller must
     * ScrubString it). Without it only the status is filled. Game thread only (EOS + UObjects).
     */
    void Resolve(FSession& Out, bool bWantToken);

    /** Overwrite a string's characters before releasing it. */
    void ScrubString(FString& S);

    // ── Endpoints (MCPFabEndpoints.cpp) — the only place that knows Fab's URLs ──

    /** GET one library page. Authorization is set from Session.Token by this function. */
    TSharedRef<IHttpRequest, ESPMode::ThreadSafe> MakeLibraryRequest(
        const FSession& Session, int32 Count, const FString& Cursor);

    /** POST the (undocumented) manifest request for one artifact. */
    TSharedRef<IHttpRequest, ESPMode::ThreadSafe> MakeManifestRequest(
        const FSession& Session, const FString& ArtifactId, const FString& AssetId, const FString& Namespace);

    /** Parsed manifest answer, or an error that names the shape Epic changed. */
    struct FManifestInfo
    {
        bool bOk = false;
        FString ManifestUrl;              // signed — never returned or logged
        TArray<FString> BaseUrls;
        FString BuildVersion;
        FString Error;
    };
    FManifestInfo ParseManifestResponse(const FString& Body, const FString& ArtifactId);

    /** HTTP failure → message with the status and a REDACTED, truncated body. */
    FString DescribeHttpFailure(const TCHAR* What, FHttpResponsePtr Response, bool bConnected);

    /** Remove bearer tokens / Epic token strings / signed-URL queries from text. */
    FString Redact(const FString& In);

    /** Host of a URL (for reporting which CDN answered without its signed query). */
    FString HostOf(const FString& Url);

    // ── Jobs (MCPFabCommands.cpp) ──────────────────────────────────────────────

    enum class EJobState : uint8 { Running, Done, Failed };

    struct FJob
    {
        FString Id;
        FString Kind;                   // library_page | asset_detail | download
        EJobState State = EJobState::Running;
        double StartedAt = 0.0;
        double FinishedAt = 0.0;
        float Percent = 0.f;
        uint64 CompletedBytes = 0;
        uint64 TotalBytes = 0;
        FString Phase;
        FString Error;
        FString ErrorCode;
        TSharedPtr<FJsonObject> Result;
        TSharedPtr<FFabDownloadRequest> Download;  // kept alive until the editor exits
    };

    FJob& NewJob(const FString& Kind);
    FJob* FindJob(const FString& Id);
    void FailJob(const FString& Id, const FString& Error, const FString& Code);
    void FinishJob(const FString& Id, const TSharedPtr<FJsonObject>& Result);
}
