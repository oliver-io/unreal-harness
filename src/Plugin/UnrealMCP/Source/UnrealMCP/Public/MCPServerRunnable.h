#pragma once

#include "CoreMinimal.h"
#include "HAL/Runnable.h"
#include "Sockets.h"
#include "Interfaces/IPv4/IPv4Address.h"

class UMCPBridge;

/**
 * Runnable class for the MCP server thread.
 *
 * Wire contract (plugin protocol 5, Private/MCPWireFraming.h): one JSON object per line,
 * ended by one line feed, in both directions. A command is parsed only once its
 * terminator has arrived — never from a partial buffer.
 */
class FMCPServerRunnable : public FRunnable
{
public:
	FMCPServerRunnable(UMCPBridge* InBridge, TSharedPtr<FSocket> InListenerSocket);
	virtual ~FMCPServerRunnable();

	// FRunnable interface
	virtual bool Init() override;
	virtual uint32 Run() override;
	virtual void Stop() override;
	virtual void Exit() override;

protected:
	/** Serve one accepted connection until it closes, idles out or misbehaves. */
	void ServeClient(FSocket& Socket);
	/** Parse, run and answer ONE complete frame. False when the connection must be closed. */
	bool HandleFrame(FSocket& Socket, const TArray<uint8>& Frame);

private:
	UMCPBridge* Bridge;
	TSharedPtr<FSocket> ListenerSocket;
	TSharedPtr<FSocket> ClientSocket;
	bool bRunning;
};
