export function copilotHistory<Role extends string>(
  messages: ReadonlyArray<{ role: Role; content: string; localOnly?: boolean }>,
) {
  return messages.filter(message => !message.localOnly)
    .map(({ role, content }) => ({ role, content }));
}
