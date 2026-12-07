export async function closeHttpServer(server, { timeoutMs = 5000, rebind = false } = {}) {
  const cleanup = async () => {
    if (rebind) return;
    try { await server?.ccdxDrainBackground?.(); }
    finally {
      const dispose = server?.ccdxCleanup;
      if (dispose) {
        delete server.ccdxCleanup;
        dispose();
      }
    }
  };
  if (rebind) {
    if (!server?.ccdxCleanup) throw new Error("The adapter listener does not support rebinding");
    server.ccdxDisconnectActivityStreams();
  } else server?.ccdxCloseActivity?.();
  if (!server?.listening) {
    await cleanup();
    return { forced: false };
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    let timer;
    const finish = (error, forced = false) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (error) reject(error);
      else resolve({ forced });
    };

    timer = setTimeout(() => {
      server.closeAllConnections?.();
      finish(null, true);
    }, timeoutMs);
    timer.unref?.();

    try {
      server.close((error) => finish(error));
      server.closeIdleConnections?.();
    } catch (e) {
      if (e?.code === "ERR_SERVER_NOT_RUNNING") finish(null);
      else finish(e);
    }
  }).finally(cleanup);
}
