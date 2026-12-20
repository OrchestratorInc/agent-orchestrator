#ifndef TINYLID_H
#define TINYLID_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/* Spoken language identification (tinylid), part of tinyasr (one static library: tinyasr.h and this header). One
   model instance is immutable after loading and
   can be shared between threads; tinylid starts no threads of its own unless allowed (tinylid_set_threads). */
typedef struct TinylidModel TinylidModel;

/* Parses a model file (tinylid.bin). The bytes are copied; the buffer can be freed afterwards.
   Returns NULL if the data is not a valid model. */
TinylidModel *tinylid_load(const uint8_t *model, size_t len);
void tinylid_free(TinylidModel *m);

/* Number of output classes and their codes (ISO 639-1 where one exists, e.g. "uk", "en"; Kurdish's two as variants of "ku": "ku-Sorani",
   "ku-Kurmanji", whatever the file calls them;
   "nospeech" in models trained with a silence class). The string lives as long as the model. */
uint32_t tinylid_num_languages(const TinylidModel *m);
const char *tinylid_language(const TinylidModel *m, uint32_t i);

/* Language probabilities for mono float audio in [-1, 1] at a sample rate of 1-768 kHz (resampled to
   16 kHz internally; only the first 30 s are used). probs_out must hold tinylid_num_languages() floats.
   exact = 1: pad to 30 s as in training (most accurate, fixed cost);
   exact = 0: only the real audio (faster for short clips, slightly less accurate).
   Returns 0 on success, -1 on invalid arguments (NULL pointers, another sample rate). */
int32_t tinylid_predict(const TinylidModel *m, const float *audio, size_t n, uint32_t sample_rate,
                        int32_t exact, float *probs_out);

/* Lets tinylid_predict_parallel split its bigger steps over up to `threads` threads (1, the default: only the
   calling one). The extra threads start on the first parallel prediction, from the thread that calls it, and
   inherit its CPU affinity (Linux, Android): pin that thread to the cores you want them on. Call it right after
   tinylid_load, before the model is used from other threads. */
void tinylid_set_threads(TinylidModel *m, uint32_t threads);

/* In place of tinylid_set_threads: tinylid_predict_parallel's steps go to your own pool (the library starts no
   thread). parallel_for(user, count, task, ctx) must call task(ctx, i) for every i in [0, count), from any threads, in
   any order, and return when all have finished; `threads`: how many it runs at once. The same types as tinyasr.h's
   tinyasr_task / tinyasr_parallel_for, so one pool can serve both. NULL: one thread again. Call it right after
   tinylid_load, before the model is used from other threads. */
typedef void (*tinylid_task)(void *ctx, size_t i);
typedef void (*tinylid_parallel_for)(void *user, size_t n, tinylid_task task, void *ctx);
void tinylid_set_parallel_for(TinylidModel *m, tinylid_parallel_for parallel_for, void *user, uint32_t threads);

/* tinylid_predict on the threads tinylid_set_threads (or tinylid_set_parallel_for) allows (one parallel prediction at a time: another one meanwhile
   runs on its caller's thread alone). The same result as tinylid_predict. */
int32_t tinylid_predict_parallel(const TinylidModel *m, const float *audio, size_t n, uint32_t sample_rate,
                                 int32_t exact, float *probs_out);

/* Limits probabilities from tinylid_predict to the languages the host can use: langs is a comma-separated
   list of codes ("ru,en"; a subtag such as "uz-Cyrl" counts as its base "uz", and a base such as "ku" allows
   its variants "ku-Sorani" and "ku-Kurmanji"). A language outside the list gives
   its probability to its most likely listed close language (Ukrainian speech with only "ru" listed counts as
   Russian; groups are stored in the model file, or built in for older files), else to "other" when the model has
   it. out (num_languages floats, may be probs itself) then sums to 1 over the listed languages and "other".
   NULL or an empty list copies probs. Returns 0, or -1 on NULL model / probs / out. */
int32_t tinylid_restrict(const TinylidModel *m, const float *probs, const char *langs, float *out);

/* Silero VAD for tinylid_speech: the bytes of silero_vad.onnx (v5 or v6, the file tinyasr_load takes; copied, the
   buffer can be freed afterwards). Call it right after tinylid_load, before the model is used from other threads.
   Returns 0, or -1 if the data is not a Silero VAD (or a pointer is NULL). */
int32_t tinylid_set_vad(TinylidModel *m, const uint8_t *vad, size_t len);

/* Only the speech in mono 16 kHz float audio, as Silero VAD hears it (music, noise and silence left out; 200 ms kept
   around each stretch of speech, stretches under 250 ms dropped), end to end in out (n floats at most, not audio
   itself): what to hand to tinylid_predict, so it hears a language and not what's around it. The result's length /
   16000 is how much speech there is. Returns how many samples were written, or -1 without tinylid_set_vad (or with a
   NULL pointer). ~1.3 ms per second of audio on a phone's big core, on the calling thread. */
int64_t tinylid_speech(const TinylidModel *m, const float *audio, size_t n, float *out);

/* Whisper/Ear log-mel input of the first 30 s: out must hold 80 * 3000 floats (mel-major). */
int32_t tinylid_log_mel(const TinylidModel *m, const float *audio, size_t n, uint32_t sample_rate,
                        float *out);

#ifdef __wasm__
/* 16-byte aligned buffers in wasm memory, for a JS host to pass model bytes and audio. */
uint8_t *tinylid_alloc(size_t len);
void tinylid_dealloc(uint8_t *p, size_t len);
#endif

#ifdef __cplusplus
}
#endif

#endif
