#pragma once

#include "CoreMinimal.h"
#include "Dom/JsonObject.h"

/**
 * Fab — the owner's online Fab library, through UE's own Fab editor plugin and the Fab session
 * the OWNER signed into in this editor (`Fab.Login` in the console, completed in the browser).
 *
 *   fab_login_status         — is a Fab session live in this editor. Never returns the token.
 *   fab_remote_library_list  — start one page of the owned library (GET /e/accounts/{id}/ue/library,
 *                              the request UE's Fab plugin itself makes). Returns a job ticket.
 *   fab_remote_asset_detail  — start a library walk (page by page) for one listing. Job ticket.
 *   fab_remote_download      — start a download of one listing's Unreal pack into an EMPTY cache
 *                              folder: the manifest request (POST /e/artifacts/{id}/manifest, the
 *                              undocumented endpoint — MCPFabEndpoints.cpp, its only caller) then
 *                              Fab's own FFabDownloadRequest (BuildPatchServices) to install it.
 *                              dry_run: validate only, no network. Job ticket.
 *   fab_remote_job_status    — poll a job: running / done / failed, progress, result.
 *
 * The token. It is copied out of Fab's session (UFabBrowserApi::GetAuthToken, by reflection — the
 * Fab module does not export its auth namespace) only for the moment a request is built, set as
 * the request's Authorization header, then scrubbed. It is never logged, returned, written or
 * put in an error: response bodies quoted in errors are redacted (MCPFabEndpoints.cpp).
 * The account id the library URL needs is the EOS account whose access token matches Fab's.
 *
 * Network work never blocks the game thread: requests complete through the HTTP module's
 * game-thread delegates and the result lands in a job record that fab_remote_job_status reads.
 * The MCP server's fab_remote_library_list / fab_remote_asset_detail tools poll the job for the
 * caller; fab_remote_download returns the ticket.
 *
 * Plugin protocol 19. Implementation split across 3 .cpp files — see MCPFabCommands.cpp for the map.
 */
namespace MCPFabCommands
{
    TSharedPtr<FJsonObject> HandleLoginStatus(const TSharedPtr<FJsonObject>& Params);
    TSharedPtr<FJsonObject> HandleRemoteLibraryList(const TSharedPtr<FJsonObject>& Params);
    TSharedPtr<FJsonObject> HandleRemoteAssetDetail(const TSharedPtr<FJsonObject>& Params);
    TSharedPtr<FJsonObject> HandleRemoteDownload(const TSharedPtr<FJsonObject>& Params);
    TSharedPtr<FJsonObject> HandleRemoteJobStatus(const TSharedPtr<FJsonObject>& Params);
}
