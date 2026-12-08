# OpenCut

Create a project, import video, images or audio, then drag your media onto the timeline. Split and trim clips, add titles or effects, and preview the cut. Use **Export** to save the finished video.

In **Captions**, you can import an SRT or ASS file or generate editable captions from the timeline’s audio. In the web edition, sign in with Nimi and connect to your primary PC. Open **Caption model** to apply the transcription model already selected on that PC, or select another available model. Generating captions sends the timeline audio to your selected route. Review the words and timing before export.

Projects and large imported media files are cached locally in this browser or desktop profile using IndexedDB and origin-private file storage (OPFS), scoped per signed-in Nimi account so switching accounts isolates project libraries. Large video and audio assets remain client-local rather than syncing through Nimi Runtime. You can keep editing during a temporary connection loss and generate captions again after reconnecting. Signing out closes the editor. Because cached media stays inside the local browser or OS profile, use a separate profile on shared computers. Desktop registrations, installations and websites each have their own library. Clearing site or profile data can erase projects. Export finished videos and retain your original media. Online fonts and stickers require a network connection. For online sound effects, use a personal Freesound API token in the Sounds panel. It stays in memory while that panel is open and is sent only to Freesound.

OpenCut Classic is by OpenCut and released under the MIT license. [Help and issues](https://github.com/nimiplatform/OpenCut/issues)
