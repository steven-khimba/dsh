const reservedVoiceIdentity = /^voice-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

export function isLiveVoiceIdentity(id: string): boolean {
  return reservedVoiceIdentity.test(id);
}
