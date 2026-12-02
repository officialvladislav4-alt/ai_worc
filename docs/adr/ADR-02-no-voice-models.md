# ADR-02 (interim): no voice models during development

Status: ACCEPTED (Founder/PO decision, 2026-12-02)

- Do not connect or call any voice model (realtime voice, STT or TTS) in development, tests or demos.
- The dialogue is tested in text: turns go through `/hooks/telephony/turn` as text and `AiPort` via `MockAi`.
- `VoicePort` (spec §13) stays an interface with no provider implementation.
- Choosing a voice provider (spec ADR-02: 20+ test calls, latency, cost) is postponed until the PO lifts this restriction.
