export function routeSubagentClick(terminal, chatEnabled, hasPane) {
  const chat = terminal?.labels?.["herdr-chat.chat"];
  if (chatEnabled && chat) {
    const provider = terminal.labels["herdr-chat.provider"];
    return {
      kind: "chat",
      overlay: {
        mod: "chat",
        kind: "dialog",
        width: 0.8,
        height: 0.8,
        props: { chat, peek: terminal.address, ...(provider ? { provider } : {}) },
      },
    };
  }

  return { kind: hasPane ? "focus" : "peek", terminal: terminal.address };
}
