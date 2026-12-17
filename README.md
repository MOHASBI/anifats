# AniFats

Anime on BMW iDrive 7. The catalog is 4anime's (`https://4anime.com.ro`):
New episodes, Popular, A to Z, Genres and Search, each a poster grid that
scrolls on into the next page. A show opens as its episodes, oldest first;
an episode plays with Japanese sound and subtitles (sub) or the English dub,
the choice at the top right of every page.

4anime hosts no video itself. Each episode page embeds the anime player
`play.anihoshi.tv/embed/hv/{series}/{episode}/{sub|dub}`, whose
`source.json` lists the episode's files for both tracks. The one played is
the "blogger" file: one MP4 of the whole episode (H.264 720p + AAC stereo,
the index first), signed, read in 2 MiB ranges. The other providers (r2,
drive) are picture only, and are the fallback.

```
4anime -> anihoshi source.json -> MP4 in ranges -> anifats-d -> viddec -> /dev/shm/mgu-video-vidfats -> mgu-render
                                                       |
                                                       +-- sound heads, then audio.m4a --> BMW MediaPlayer
```

## Playing while it downloads

An episode starts a few seconds after the tap (about 8 s on the live site),
with the rest fetched behind the play:

- The MP4 is read from its start in ranges; its frames go to `video.h264`
  and the index viddec reads, as they arrive. The picture starts once 6 s of
  it is in.
- The car's player only plays finished files. So the sound is written as
  "heads", complete MP4s of the sound fetched so far: the first at 30 s, then
  longer ones (about 2x each: 30 s, 90 s, 210 s, ...). The play starts on the
  first and hops to the newest one 20 s before the one playing ends. When the
  sound is whole it moves to `audio.m4a`, and the heads are deleted.
- If the play catches up with the download (a slow link, a seek ahead), the
  picture and sound hold where they are and the page says Buffering until
  enough is in. The bar shows how much is downloaded and what has played.
- A signed address expires about 29 minutes after it is given out. When
  one does, the service asks the player for a fresh one and carries on.
- A transfer that brings nothing for 10 s, or is cut, is asked for again from
  where it stopped. With the internet gone the episode plays on with what is
  downloaded and the download waits, up to 15 minutes, for it to come back.

## The app

Rail: New, Popular, A-Z, Genres, Search (and Playing, while an episode
plays). A show's page has its poster, status, genres and description, Play
E1, the latest episode and all episodes. With more than 12, **Go to episode**
opens a number pad: type the number, then Play it or Show in list. The player: Back, -10 s,
Play/Pause, +10 s, Skip intro (from the player's own intro times), the next
episode, a tap on the bar to seek, and the next episode counted down at the
end. An episode with no sub (or dub) plays the other track and says so; one
that cannot be played offers the other track and Again.

Subtitles: the player sends them as WebVTT files beside the video (the
picture has none in it). Sub episodes show the full English text, dub
episodes the forced lines (signs, songs) when there are some. The service
fetches the file with the episode and the app draws the lines over the
picture; CC in the player turns them off.

**Full screen** makes the picture as wide as the screen. The screen is 8:3 and
an episode 16:9, so a third of the picture's height is cut (a sixth at the top
and at the bottom). **Fit picture** shows all of it again; the choice is kept.

Drawn on the GPU through `mgu-render` (posters fade in, lists scroll with
easing). Without it the same pages are drawn in software and the episode
plays as sound.

## Settings

`native/anifats-d/config.json`:

```
{"site": "https://4anime.com.ro", "audio": "sub", "maxHeight": 1080, "stream": ""}
```

`audio` is the default track; `maxHeight` below 720 picks the 360p file.

## On the car

Needs the MGU Store with its uplink (`mgu-uplink`) online, `mgu-render`
0.6.11 and `mgu-deploy` 0.7.0. Push this repository to GitHub and add it in
the Store on its branch: the Store builds the app on the car and installs the
tools from the committed files.

Root has no internet on the car. Everything that goes out (the catalog,
posters, the episode) runs in `fetch.js` as a uid of the service's own, which
the uplink is told about; `ctl.sock` belongs to the app's uid alone. The
service's log is `/var/opt/anifats-d/log/anifats-d.log`.
**Export** on the Log page uploads the end of the log (up to 3000 lines) to
paste.rs and shows the link as a QR code: scan it with a phone to get the
log as a text file. Anyone with the link can read it; **Delete
the upload** takes it down, and a new export deletes the one before. When
paste.rs fails twice the log goes to dpaste.com, which deletes it after a day
(it cannot be deleted before). Set
`"pasteSite"` in `/var/opt/anifats-d/config.json` for another paste site
that works the same way (POST the text, the answer is its link).

**Refresh** in the rail (tap it twice) drops everything the app holds and
starts the service again: it exits with code 75 and systemd's
`Restart=on-failure` brings it back in 3 s, reading its code and config
afresh. No head unit restart is needed for a stuck play or a catalog that
will not load.

The app shows it too: **Log** at the foot of the rail, newest first. It
records each command from the app and each state the car's player reports,
with where the play stood (time, sound file, how much is fetched).

When the car's player stops or pauses by itself (another sound, a call), the
episode is held as paused and Play goes on from there. Only a stop at a sound
head's end is the head running out (the wait for the rest of the sound). A
stop that stays just after a command of ours (a seek, Skip intro) plays the
file again at that place, at most three times a minute.

When the car's player starts again by itself after a pause in the app, it is
paused again (and stopped, should it not take that). Play pressed once more in
the car after that is followed, picture and sound.

`viddec` and its video file are the same as VidFats'. One of the two apps
plays at a time.

## Build the app

BMW's `oap-sdk` is not in this repository and must never be committed. The
Store generates it on the car; built here, the head unit generates it when
the package is installed.

```
python3 kit/tools/build.py anifats
```

That writes `dist/anifats@0.1.7.tgz`.

## Native tools

```
native/anifats-d     service (node afd.js), its internet helper (fetch.js), the catalog (anime.js),
                     the MP4 reader (mp4.js)
native/viddec        GPU decoder (prebuilt/viddec committed)
native/mgu-render-id7-touch   optional full-width touch
```

What the anime player offers for an episode, and a short fetch of it, from
this Mac:

```
node native/anifats-d/fetch.js probe overgeared-episode-12-english-subbed sub
```

## Tests

```
cd native/anifats-d
node test/test_mp4.js      # the MP4 reader against ffprobe/ffmpeg; expiring addresses
node test/test_anime.js    # the catalog and the player against a stand-in of the site
node test/test_fetch.js    # HLS (the old path, still there for play {url})
node test/test_early.js    # the play before the fetch is over: sound heads, hops, holds
node test/test_daemon.js   # the service over its socket, viddec a stand-in
node test/test_car.js      # the car player's own stops and pauses (a seek, the phone's sound)
node test/test_net.js      # a link that stalls, cuts and goes away; the log's upload
node test/test_app.js      # the built app against the service (build the app first)
# the same on the head unit's Node, as root:
cd ../..
docker run --rm -v "$PWD:/src:ro" node:8.16.2-alpine sh -c \
  'cp -r /src /tmp/v && chmod -R a+rX /tmp/v && cd /tmp/v/native/anifats-d && sh check.sh && node test/test_fetch.js && node test/test_car.js && node test/test_net.js && node test/test_daemon.js && node test/test_anime.js && node test/test_mp4.js && node test/test_root.js && node test/test_app.js'
```

`ANIFATS_SHOTS=<folder> node test/test_app.js` also writes the pages as PNGs.
Tests that need ffmpeg skip without it.
