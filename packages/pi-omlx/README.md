# pi-omlx

[Pi](https://pi.dev) model provider for [oMLX](https://github.com/jundot/omlx) servers, local or remote.

## Install

```bash
pi install npm:pi-omlx
```

## Configure

Run `/login omlx` and enter the server URL and an optional API key. The default URL is `http://127.0.0.1:8000`. The URL can include `/v1` or leave it out. Pi saves both values in `auth.json`.

Environment variables configure the same values without `/login`. A stored credential takes precedence:

```bash
export OMLX_BASE_URL=http://studio.local:8000
export OMLX_API_KEY=your-omlx-key
```

A stored key without a URL uses the local default server. Pi connects to one oMLX server at a time. To use another server, run `/login omlx` again.

Use the main oMLX API key or a sub key. A sub key that cannot read `/v1/models/status` still lists and runs models, but Pi then sees no thinking levels or load state.

## Models

Pi reads oMLX's chat models (`llm` and `vlm`) from `/v1/models`, and context sizes, output limits, thinking levels, and load state from `/v1/models/status`. Vision models accept images. Pi saves the catalog, so models are available at startup before the server answers. `/omlx` and `/model` refresh it.

## Thinking levels

Each model offers the thinking levels oMLX reports for it:

- Models with effort levels, such as `low` to `max`, offer those levels. Pi sends the level as `reasoning_effort`. Off sends `reasoning_effort: "off"`, which oMLX turns into `enable_thinking: false`. Off is unavailable when oMLX reports no off level for the model.
- Models with only an on/off switch offer off and medium. Pi sends them as `chat_template_kwargs.enable_thinking`.
- Other models have no thinking control.

Use `/thinking` to change the level for the current session.

## `/omlx`

`/omlx` lists only oMLX models, with load state, context size, and saved thinking default. Select a model, then:

- **Use** selects it for the session. For thinking models, Pi then asks for a thinking level and saves it as that model's default in `omlx.json` in the Pi agent directory.
- **Load** loads an unloaded model. Press Escape to stop waiting; oMLX can continue loading.
- **Unload** unloads a loaded model after confirmation. oMLX aborts that model's active requests.

Pi applies a saved default when you select the model with `/omlx`, `/model`, or model cycling, and when an empty session starts with it. A session with messages keeps its recorded level.

```json
{
  "thinking": {
    "Inkling-2-Mini-oQ4e-mtp": "high"
  }
}
```

## Prompt cache

oMLX reports cached prompt tokens in streamed usage. Pi shows them as cache reads in the footer and session usage.
