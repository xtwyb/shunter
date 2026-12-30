# Cursor → Shunter

Cursor uses the OpenAI protocol. Point its OpenAI provider at Shunter and add the virtual models you want to use.

## Setup

1. Open **Settings → Models**.
2. Set **OpenAI API Key** to one of your `auth.clientKeys` (any non-empty value if client keys are disabled).
3. Enable **Override OpenAI Base URL** and set it to:

   ```
   http://127.0.0.1:8787/v1
   ```

4. Add a custom model named `shunter/auto` (and optionally `shunter/cheap` and `shunter/best`).

Select `shunter/auto` in the model picker. Cursor's requests will be routed per task: code edits lean toward strong code models, explanations and chat toward cheaper ones.

## Notes

- Keep the `/v1` suffix on the base URL — Cursor appends `/chat/completions`.
- Use `http://127.0.0.1:8787/v1` for a local Shunter. To share it across machines, bind Shunter to `0.0.0.0`, put it behind TLS, and set `auth.clientKeys` before exposing it.
- If Cursor reports an unknown model, make sure the name matches exactly (`shunter/auto`, lowercase).
- To force one backend, add a custom model named `provider/model`, e.g. `deepseek/deepseek-chat`.
