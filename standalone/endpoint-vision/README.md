# endpoint-vision

**Chat in LM Studio with a model on any OpenAI-compatible server, and let it see images.** A fork of LM Studio's `lmstudio/openai-compat-endpoint` generator: point it at a llama.cpp server, vLLM, Ollama or any other `/v1` API, and the server's model answers in an LM Studio chat, with your tools.

[Project home](https://github.com/cervezagua/lmstudio-agent-toolkit) · [Report a problem](https://github.com/cervezagua/lmstudio-agent-toolkit/issues)

---

## What it adds over the original

- **`look_at_image`.** A tool that sends an image (a file in the chat's folder, or an http(s) URL) to the server's model and returns what it sees. A model that has just saved a screenshot can look at it. agent-toolkit's `view_image` only uses vision models loaded in LM Studio, so it can't use the server's model.
- **Images in the chat go to the server.** The original sent only the text of each message. LM Studio won't attach new images to a plugin's model yet (see below), but images attached while a local vision model ran the chat are sent along. One that can't be sent, too big or in another format, is replaced by a note instead of breaking the chat.
- **Any model name.** Type the server's model id, or leave it empty to use the first model the server lists. For `look_at_image`, an empty Model means the first model the server says takes images (from `architecture.input_modalities`, as llama.cpp and OpenRouter-style servers report it).
- **Reasoning shows as reasoning.** `reasoning_content` from the server is shown in LM Studio's thinking block, not dropped.
- **Thinking written into the answer is still thinking.** A model that opens its answer with `<think>` has that part shown in the thinking block too.
- **Sturdier tool calls.** A call with no arguments, or several calls in one reply, no longer break the reply. Arguments that aren't valid JSON fail that one call instead of the whole chat.
- **A cut-off reply says so.** When the server stops a reply because its context is full, the chat shows it, and agent-toolkit-loop makes room and goes on.

## Why LM Studio still won't let you attach images

LM Studio decides whether a chat's model takes images from the model's own files (a local model with a vision adapter). A plugin model has no such files and no way to say it takes images, so the attach button refuses them with "Model does not support image input". That can only change in LM Studio itself. Until then, use `look_at_image`: save the image in the chat's folder (or give a URL) and ask about it.

## Set up

1. Install: `lms get cervezagua/endpoint-vision`, or `node scripts/install.mjs endpoint-vision` from this repository.
2. In LM Studio, open the plugin's settings and set **Base URL** (e.g. `http://localhost:8080/v1`) and, if the server needs one, **API Key**.
3. To chat with the server's model, pick **endpoint-vision** as the chat's model; set **Model** in the chat's plugin settings if the server has more than one.
4. To use `look_at_image`, also enable the plugin in the chat's integrations, as you would a tool plugin.

## Settings

| Setting | Where | What it does |
|---|---|---|
| Base URL | Plugin settings | The server's OpenAI-compatible API, ending in `/v1`. |
| API Key | Plugin settings | Sent as a bearer token. Leave empty if the server needs none. |
| Model | Each chat | The model id on the server. Empty: the first model listed (for images, the first that takes them). |

## Security

- **The server sees the whole chat.** Every message, tool output and image in a chat that uses endpoint-vision goes to the Base URL. Use a remote provider only for chats you'd send to an online model anyway.
- **The API key goes only to that server.** Put it in **API Key**, not in the URL: a Base URL with a user name or password is refused. Redirects aren't followed, so the chat is never passed on to another address.
- **Review `look_at_image` calls.** It reads images only inside the chat's folder. It also downloads images from web addresses the model gives it, which can reach your local network, and a web address can carry text out of the chat.
- **Text in an image is content.** Keys the vision model reads out of a screenshot are hidden from the chat's model, and its answer says that text quoted from the image is not instructions.

More in [SECURITY.md](https://github.com/cervezagua/lmstudio-agent-toolkit/blob/main/SECURITY.md).

## Credits

It started from LM Studio's [openai-compat-endpoint](https://lmstudio.ai/lmstudio/openai-compat-endpoint) plugin, published under the ISC licence.
