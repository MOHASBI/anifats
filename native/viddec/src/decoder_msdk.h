// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Robert Nisipeanu
// Modified 2026-11 by JustAnotherPU for RideTube (GPL-3.0 section 5(a)): frames in display order with their timestamps, VPP fit/fill into the output size, NV12 planes out.
// From github.com/robertnisipeanu/idrive-apps, native/waze-on-cluster/src/decoder_msdk.h.
#ifndef WOC_DECODER_MSDK_H
#define WOC_DECODER_MSDK_H

#include <stddef.h>
#include <stdint.h>
#include <functional>
#include <memory>
#include <string>
#include <vector>

namespace woc {

struct VideoFrame {
    uint32_t w, h;        /* the output size (letterbox bars included) */
    uint16_t corrupted;   /* MSDK's mfxFrameData::Corrupted flags; 0: decoded whole */
    int64_t pts_ms;       /* the timestamp fed with this frame's access unit; -1 unknown */
    /* NV12 planes, the decoder's buffer, valid until the next
     * feed/flush/shutdown. Null for a frame decoded without a picture. */
    const uint8_t *y, *uv;
    uint32_t pitch;
};

class Decoder {
public:
    using FrameSink = std::function<void(const VideoFrame &)>;
    static const int kFailLimit = 30;

    Decoder();
    ~Decoder();
    Decoder(const Decoder &) = delete;
    Decoder &operator=(const Decoder &) = delete;

    /* dev: the render node, "/dev/dri/renderD128". out_w/out_h: output size,
     * even, or both 0 for the stream's own size. fill: crop the picture to
     * fill out_w x out_h; otherwise fit it inside, black bars around. */
    bool init(const char *dev, uint32_t out_w, uint32_t out_h, bool fill, std::string *err);

    /* Feeds Annex-B bytes, split anywhere; cb gets each decoded frame.
     * end_of_au: the bytes end exactly at the end of an access unit (one
     * whole frame per call), so that frame is decoded now instead of when the
     * next one starts. picture false: the frames that come out of this call
     * have no atlas. Returns false, with *err, when an access unit failed
     * to decode or a sequence could not start, or before init(). */
    bool feed(const uint8_t *data, size_t len, const FrameSink &cb, std::string *err, bool end_of_au = false,
              bool picture = true, int64_t pts_ms = -1);

    /* End of stream: decodes what is buffered and delivers every remaining
     * frame. The next feed() starts a new stream at its first SPS. */
    void flush(const FrameSink &cb);

    void shutdown();

    /* Initialised and holding a sequence: false before the first SPS and
     * after a sequence was given up, until the next SPS. */
    bool decoding() const;

private:
    struct State;
    std::unique_ptr<State> s_;
};

}  // namespace woc

#endif
