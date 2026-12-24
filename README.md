# VoXtream3 TTS for Obsidian

[Русская версия](README.ru.md)

VoXtream3 TTS reads selected text from Markdown notes and PDFs aloud in Obsidian. Speech is generated locally on your computer. The plugin runs inside Obsidian, not as a standalone app or web server.

You can use `voxtream3-tts` alongside the original narrator plugin. They have separate IDs and settings.

**Components:** [voxtream_tts_core](https://github.com/Mister-Iskan/voxtream_tts_core) and [yt_cut](https://github.com/Mister-Iskan/yt_cut).

**Target platforms:** macOS on Apple silicon (ARM64) and Windows x64. The plugin has not yet been submitted to the Obsidian Community directory.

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

The panel shows **Model loaded** once the first audio packet arrives. Pausing or stopping playback keeps the model in memory. The plugin unloads it after five minutes of inactivity.

Click **⏻ Unload model** to stop reading and free memory without disabling the narrator. Select some text and press **▶** to reload the model and start reading. Disabling the narrator also unloads the model and hides the panel.

## Voice from YouTube

1. Open **Settings → VoXtream3 TTS → Voice from YouTube** and paste a YouTube link. Only use videos you have permission to download.
2. Enter the start and end times for a clip of 3–20 seconds. **Voice name** sets the MP3 file name. Leave it blank to generate a name automatically.
3. Click **Save MP3**. The new file appears under **Voice → Custom MP3**. Your current voice stays selected until you choose another one.

The progress bar shows the current processing stage. The download percentage refers to the bytes in the clip, not the entire video. Click **Cancel** to stop. If the network stops responding, the plugin gives up after 100 seconds.

Open **For developers → YouTube cutter log** at the bottom of the settings tab to see the last 50 events in the current session, including retries and errors. Closing settings does not clear the log. It stays available until you reload the plugin or click **Clear log**.

The managed environment includes the cutter. If you use an external Python environment, you also need [youtube-audio-cutter](https://github.com/Mister-Iskan/yt_cut) 0.1.0, FFmpeg with ffprobe, and Node.js. The plugin checks the MP3 duration reported in `durationMs` before adding the voice.

## How it works

Obsidian sends the original selection to a Python child process as a JSONL command. Python can strip Markdown formatting and join lines before splitting the text into segments. VoXtream3 streams PCM audio as it generates speech. The player uses the Web Audio clock to schedule packets back to back, without waiting for the previous packet to finish.

Numbers pass through unchanged. VoXtream3 handles number pronunciation and word stress.

### Languages

The plugin offers two independent settings for the 80 languages supported by VoXtream3:

- **Interface language** changes the settings and narrator panel immediately. **Automatic** follows Obsidian’s language and falls back to English. Translations are bundled with the plugin and work offline. Languages other than English and Russian were machine-translated and may contain errors.
- **Text language → Automatic** picks the first supported language from your operating system’s preferences at startup. It falls back to Obsidian’s language, then English. It does not detect the language of the selection. New installations default to **Automatic**. The plugin keeps any language you previously selected.

The local environment includes language-specific modules such as Renikud for Hebrew, CATT for Arabic, PyThaiNLP and ThaiG2P for Thai, and RUAccent for Russian. They load as needed when the model starts or when you first read in that language. No separate downloads in Obsidian are required.

During setup, the core prepares the models and checks speech synthesis for the supported languages. To prepare only specific languages in an external Python environment, run the following command in that environment with the language codes you need:

```sh
./.venv/bin/python -m tts_core --prepare --language ar --language he --language th
```

### JSONL protocol

The plugin sends `speak`, `consumed`, `skip`, and `cancel` commands over `stdin`. The core returns `started`, `audio`, `completed`, and `error` events over `stdout`.

- Each active request emits one `started` event before `audio` and `completed`. An `error` can arrive before `started`. The client ignores late events for canceled request IDs, but still checks line size and JSON validity.
- `completed` marks the end of synthesis, not playback. The player finishes playing any queued packets.
- Python allows up to three unacknowledged packets. The player acknowledges a packet only after playing or discarding it, so the buffer does not grow while paused.

The plugin shuts down the idle Python process five minutes after synthesis finishes or is canceled. There are no HTTP endpoints or temporary WAV files. The speaker encoder does not use Torch Hub.

### PCM packets

- The plugin sets `"audioMode":"pcm"` in the `params` of each `speak` command. The first four packets contain up to 240 ms of audio each. Subsequent packets contain up to 960 ms each. These figures describe audio duration, not synthesis latency.
- Each `audio` event contains `mimeType: "audio/pcm"`, `sampleRate`, `channels: 1`, `sampleFormat: "s16le"`, `audioBase64`, and `sentenceIndex`. Several packets can share the same `sentenceIndex` because it identifies a text group.
- Sending `skip` with the current `sentenceIndex` stops synthesis for that group. The player discards any packets it has already received for the group and acknowledges them with `consumed`.
- The optional `speakingRate` parameter defaults to 4 syllables per second. At speeds above 1×, the player uses WSOLA to shorten PCM packets. At 1×, it passes them to Web Audio unchanged.
