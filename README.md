# VoXtream3 TTS for Obsidian

[Русская версия](README.ru.md) · [Original VoXtream3 model](https://huggingface.co/herimor/voxtream3)

VoXtream3 TTS reads selected text from Markdown notes and PDFs aloud in Obsidian. Speech synthesis runs **locally on your CPU**. After setup, you can read offline without a dedicated GPU.

- **Built-in voices:** Choose a male or female voice and start reading without providing a recording.
- **Voice cloning:** Use 3–20 seconds of clear speech from an MP3 or a YouTube clip. The plugin processes the sample locally. Only use voices you have permission to clone.
- **RAM usage:** On a MacBook Air (M4, 16 GB), peak memory use was **3.8 GB for Russian** and **4.2 GB for English**. We measured the Python process alone while loading the model and preparing the built-in male voice. These figures exclude Obsidian and are not minimum requirements.

The plugin runs inside Obsidian, not as a standalone app or web server. You can use `voxtream-tts` alongside the original narrator plugin. They have separate IDs and settings.

**Components:** [voxtream_tts_core](https://github.com/Mister-Iskan/voxtream_tts_core) and [yt_cut](https://github.com/Mister-Iskan/yt_cut).

**Target platforms:** Obsidian Desktop 1.8.7 or later on macOS (Apple silicon), Windows x64 and Linux (x64 or ARM64, experimental). On Linux, use a glibc-based distribution such as Ubuntu 24.04 with `curl` and `tar` in `/usr/bin`.

**Upgrading from 0.1.8 or earlier?** Choose **Local environment → Repair** once to install the new core. Repair verifies and reuses compatible model weights and keeps your MP3s. The new core can synthesize up to five text groups ahead and automatically tunes CPU threads on Windows and macOS.

## Network access

On Windows x64, setup also downloads the Visual C++ runtime from conda-forge into the private environment. It does not change system libraries.

**Reading aloud works offline** once the local environment is ready. The plugin sends the selected text to a Python process on your computer. It does not upload your notes, voice samples, or generated speech.

- **Install and Repair.** After you confirm, the plugin checks for **10 GB of free space**, downloads several gigabytes and installs the runtime locally. GitHub hosts the TTS core, YouTube cutter, Python, uv, and other tools. PyPI, conda-forge, and npm supply dependencies and audio tools. On Linux, the plugin also downloads eSpeak NG from Debian and CPU packages from PyTorch. Hugging Face and GitHub supply model weights and language resources. The MB counter tracks the main model files, including verified files reused from an earlier attempt.
- **Voice from YouTube.** When you click **Save MP3**, the cutter sends the video ID to YouTube to get the audio stream URL and downloads audio from `googlevideo.com`. It trims and encodes the clip locally. The voice name you enter is used only as a local file name.

## Files outside the vault

The plugin stores the runtime and voice samples outside your vault so all vaults on the same device can share them without syncing gigabytes of data.

| Platform | Data folder |
|---|---|
| macOS | `~/Library/Application Support/VoXtream3/` |
| Windows | `%LOCALAPPDATA%\VoXtream3\` |
| Linux | `$XDG_DATA_HOME/VoXtream3/` or `~/.local/share/VoXtream3/` by default |

- `managed/cache/prompts/` stores local voice encodings, including custom voices. Removing an MP3 does not erase its cached encoding. Removing the environment clears the cache.
- `managed/` contains Python, the TTS core, the cutter, audio tools, models, dictionaries, caches, and temporary files.
- `.model-cache-v1/` keeps completed model files if setup fails or is canceled. Setup checks their SHA-256 hashes before reuse and clears the cache after a successful install or repair.
- `voices/` contains your custom MP3s and saved YouTube clips. The selected file name is saved in the vault’s plugin settings and may sync, but the MP3 itself stays outside the vault.

To free disk space, choose **Settings → VoXtream3 TTS → Local environment → Remove…** before uninstalling the plugin. This removes the runtime and model cache for **all vaults on this device** and keeps `voices/`. Uninstalling the plugin in Obsidian alone leaves these folders on disk.

## License

The plugin code is licensed under [MIT](LICENSE). [Third-party code in the bundle](THIRD_PARTY_NOTICES.txt), runtime components, and models have their own licenses. The [VoXtream3 model weights](https://huggingface.co/herimor/voxtream3) are licensed under [CC BY-NC 4.0](https://creativecommons.org/licenses/by-nc/4.0/).

## Usage

Select text in a Markdown note or a PDF with a text layer in the main Obsidian window. Click the speaker icon in the left ribbon, press **▶** on the narrator panel at the bottom, or run **Read selection aloud** from the command palette.

- **Playback controls.** Skip to the next segment, change the speed, or adjust the volume from the narrator panel. Starting a new selection replaces the current reading. You can hide the panel in settings.
- **Speech rate (syllables per second)** sets the target pace for the next reading. Choose a value from 2 to 6. The default is 4.
- **Playback speed** changes the speed of audio that has already been generated. You can adjust it from 1× to 2× during playback without raising the pitch.
- **Voice.** Choose one of two built-in voices or select **Voice → Custom MP3**. Click **Add voice**, copy an MP3 with 3–20 seconds of clear speech into the folder that opens, then select the file from the list. Voice samples are not copied when the plugin is synced.

### Loading and unloading the model

Opening Obsidian does not load the model. When you manually enable the narrator, the plugin loads the model in the background using the selected language and voice. It does not play the test phrase. You can start reading before loading finishes. The plugin reuses the same Python process unless the environment path changes.

The panel shows **Model loaded** when the core signals readiness (on older cores, at the first audio packet). **Load the model when Obsidian starts** is off by default. It runs silently and does not install anything. Pausing or stopping playback keeps the model in memory. Under **Narrator**, choose how long it stays loaded when idle: 5 (default), 10, 15, 30, or 60 minutes.

Click **⏻ Unload model** to stop reading and free memory without disabling the narrator. Select some text and press **▶** to reload the model and start reading. Disabling the narrator also unloads the model and hides the panel.

## Voice from YouTube

1. Open **Settings → VoXtream3 TTS → Voice from YouTube** and paste a YouTube link. Only use videos you have permission to download.
2. Enter the start and end times for a clip of 3–20 seconds. **Voice name** sets the MP3 file name. Leave it blank to generate a name automatically.
3. Click **Save MP3**. The new file appears under **Voice → Custom MP3**. Your current voice stays selected until you choose another one.

The progress bar shows the current processing stage. The download percentage refers to the bytes in the clip, not the entire video. Click **Cancel** to stop. If the network stops responding, the plugin gives up after 100 seconds.

Open **For developers → YouTube cutter log** at the bottom of the settings tab to see the last 50 events in the current session, including retries and errors. Closing settings does not clear the log. It stays available until you reload the plugin or click **Clear log**.

The managed environment includes the cutter. If you use an external Python environment, you also need [youtube-audio-cutter](https://github.com/Mister-Iskan/yt_cut) 0.1.0, FFmpeg with ffprobe, and Node.js. The plugin checks the MP3 duration reported in `durationMs` before adding the voice.

## Reporting an error

If setup fails, click **Copy error report** in the installation window. For model loading, playback, or YouTube errors, open **Settings → VoXtream3 TTS → For developers**. The latest report stays in memory until another error replaces it or the plugin reloads.

If model files are missing or damaged, choose **Local environment → Repair**.

Review the report and paste it into a [GitHub issue](https://github.com/Mister-Iskan/voxtream_tts_obsidian/issues) with the steps to reproduce the problem. Nothing is submitted automatically. The report includes the plugin and Obsidian versions, platform, operation, and available error codes, not your notes, local paths, or download links.

## How it works

Obsidian sends the original selection to a Python child process as a JSONL command. Python can strip Markdown formatting and join lines before splitting the text into segments. VoXtream3 streams PCM audio as it generates speech. The player uses the Web Audio clock to schedule packets back to back, without waiting for the previous packet to finish.

Numbers pass through unchanged. VoXtream3 handles number pronunciation and word stress.

### Languages

The plugin offers two independent settings for the 80 languages supported by VoXtream3:

- **Interface language** changes the settings and narrator panel immediately. **Automatic** follows Obsidian’s language and falls back to English. Translations are bundled with the plugin and work offline. Languages other than English and Russian were machine-translated and may contain errors.
- **Text language → Automatic** picks the first supported language from your operating system’s preferences at startup. It falls back to Obsidian’s language, then English. It does not detect the language of the selection. New installations default to **Automatic**. The plugin keeps any language you previously selected.

The local environment includes language-specific modules such as Renikud for Hebrew, CATT for Arabic, PyThaiNLP and ThaiG2P for Thai, and RUAccent for Russian. They load as needed when the model starts or when you first read in that language. No separate downloads in Obsidian are required.

Setup downloads resources for all supported languages but tests offline speech only in the selected text language. To prepare specific languages in an external Python environment, run the following command there with the language codes you need:

```sh
./.venv/bin/python -m tts_core --prepare --language ar --language he --language th
```

### JSONL protocol

The plugin sends `speak`, `consumed`, `skip`, and `cancel` commands over `stdin`. The core returns `started`, `ready` (v2), `audio`, `completed`, and `error` events over `stdout`.

- Each active request emits one `started` event before `audio` and `completed`. An `error` can arrive before `started`. The client ignores late events for canceled request IDs, but still checks line size and JSON validity.
- `completed` marks the end of synthesis, not playback. The player finishes playing any queued packets.
- Python allows up to 20 unacknowledged packets in v2 (three in v1). The player acknowledges a packet only after playing or discarding it, so the buffer does not grow while paused.

The idle timer starts when synthesis finishes or is canceled. There are no HTTP endpoints or temporary WAV files. The speaker encoder does not use Torch Hub.

### PCM packets

- The plugin sets `"audioMode":"pcm"` in the `params` of each `speak` command. With `"streamVersion":2`, all packets contain up to 240 ms of audio each. The player normally buffers 720 ms before playback and 1.44 s after an underrun; a short final clip plays without waiting. Legacy cores can send packets up to 960 ms. These figures describe audio duration, not synthesis latency.
- Each `audio` event contains `mimeType: "audio/pcm"`, `sampleRate`, `channels: 1`, `sampleFormat: "s16le"`, `audioBase64`, and `sentenceIndex`. Several packets can share the same `sentenceIndex` because it identifies a text group.
- Sending `skip` with the current `sentenceIndex` stops synthesis for that group. The player discards any packets it has already received for the group and acknowledges them with `consumed`.
- The optional `speakingRate` parameter defaults to 4 syllables per second. At speeds above 1×, the player uses WSOLA to shorten PCM packets. At 1×, it passes them to Web Audio unchanged.
