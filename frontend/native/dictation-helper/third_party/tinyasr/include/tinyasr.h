/* tinyasr: on-device speech recognition (streaming with pause / end-of-turn detection, or a whole file).
 * Audio: mono float, 16 kHz, [-1, 1]. Not thread-safe per object; models can serve several sessions (each call runs
 * on the caller's thread, or on more: see tinyasr_set_threads).
 * Returned strings are UTF-8 JSON owned by the object, valid until its next call.
 * Model files are checked when loaded: a corrupted file, or one for another version, makes tinyasr_load return NULL
 * with the reason; it never crashes. Every function accepts NULL for its object and then does nothing: it returns
 * NULL (pointers), 0 (tinyasr_chunk_ms) or -1 (tinyasr_file_progress). So a failed load needs no special path. */
#ifndef TINYASR_H
#define TINYASR_H
#include <stddef.h>
#include <stdint.h>
#ifdef __cplusplus
extern "C" {
#endif

typedef struct tinyasr_models tinyasr_models;
typedef struct tinyasr_session tinyasr_session;
typedef struct tinyasr_file tinyasr_file;

/* Version of the library (its API and the model files it reads): 8. Adds optional paragraph / line-break formatting
 * via tinyasr_set_para (TPAR4 int4 model files). Reads Silero VAD v5 or v6 and TZF7 model files (which may set
 * per-model VAD thresholds "vad_on" / "vad_off"), TZF6 files (whose languages carry their writing rules: timed units
 * per character for Chinese, its own sentence ends 。？！), TZF5 files (which may give the first token block to the
 * first language alone, for a model without English such as fr-de), TZF4 files (TZF3 plus a per-language decoder
 * vector, so a dialect code shapes the output), TZF3 files, which name their languages, and the TZF1 / TZF2 files of
 * version 2. Language codes are matched case-insensitively. */
uint32_t tinyasr_version(void);

/* Model files from memory (copied): the recognizer (.tzf, int4, uncompressed; with its end-of-turn head, else a
 * sentence ends after 1.6 s of silence) and silero_vad.onnx (v5 or v6). NULL on failure, with the reason in err. */
tinyasr_models *tinyasr_load(const uint8_t *asr, size_t asr_len, const uint8_t *vad, size_t vad_len, char *err,
                             size_t err_len);
/* Same as tinyasr_load, reading directly from disk paths (std builds): streams the .tzf one tensor at a time so the
 * raw file buffer is never held in RAM alongside the packed model. */
tinyasr_models *tinyasr_load_file(const char *asr_path, const char *vad_path, char *err, size_t err_len);
/* Optional paragraph / line-break model (.tpar, uncompressed, copied). Call after tinyasr_load while no session or
 * file is running; NULL disables paragraphing. When loaded, both live sessions and file transcriptions insert "\n" or
 * "\n\n" words (with join=true) at line and paragraph boundaries. Returns 1 on success, 0 on failure (reason in err). */
int tinyasr_set_para(tinyasr_models *m, const uint8_t *para, size_t para_len, char *err, size_t err_len);
int tinyasr_set_para_file(tinyasr_models *m, const char *para_path, char *err, size_t err_len);
void tinyasr_free(tinyasr_models *m);
uint32_t tinyasr_chunk_ms(const tinyasr_models *m); /* 0 for NULL */
/* The model's languages: codes its file names ("en", "uz_cyrillic", ...), in its order; the library knows none of its
 * own. Strings valid while the models are loaded; 0 / NULL for NULL or i out of range. */
uint32_t tinyasr_lang_count(const tinyasr_models *m);
const char *tinyasr_lang(const tinyasr_models *m, uint32_t i);

/* Threads. By default every call runs on the thread that makes it. The bigger steps of a pass (matrix products,
 * attention heads, row blocks of a layer) can be split over more threads instead, with the same results to the bit for
 * any number of threads. Two ways, set on the models while no session or file of them is running (simplest: right
 * after tinyasr_load):
 *
 * tinyasr_set_threads(m, n): the library's own n - 1 extra threads (n = 0, 1: none). They start on the first parallel
 *   step, from the thread that makes that call, and inherit its CPU affinity (Linux, Android): pin that thread to the
 *   cores you want and the extra threads follow. Between steps they spin briefly, then sleep: about as long as waking
 *   takes, measured, on x86-64 and wherever all the cores they may run on share one clock (Linux, Android: e.g.
 *   pinned to a phone's big cores, below); elsewhere ~tens of us (a phone core that sleeps lets its clock drop).
 *   Live sessions run the beam search of their re-decodes on the calling thread (its steps are too small to share);
 *   tinyasr_free ends them.
 * tinyasr_set_parallel_for(m, parallel_for, user, n): your own pool runs the tasks; the library starts no thread.
 *   parallel_for(user, count, task, ctx) must call task(ctx, i) for every i in [0, count) - from any threads, in any
 *   order, possibly at the same time - and return when all have finished. It may be called from any thread, also from
 *   several at once (sessions of the same models on different threads). task must not call back into tinyasr. n: how
 *   many tasks run at once (steps too small to be worth splitting stay on the calling thread). NULL: back to one thread.
 *
 * How many: the cores of the fastest cluster. Steps wait for their slowest task, so mixing big and little cores (or two
 * clusters) is often slower than the big ones alone. Measured: Snapdragon 8 Elite, 2 threads on its 2 prime cores:
 * ~1.5x (more threads: no faster); Apple M5 Pro, 4 threads: ~2x on files, ~1.7x streaming. Builds without std: one
 * thread, both functions do nothing.
 *
 * Android: pin the thread that calls tinyasr to the big cores (cpu_capacity close to the largest), then give that many
 * threads. Call this on that thread before the first session / file call:
 *
 *     #define _GNU_SOURCE
 *     #include <sched.h>
 *     #include <stdio.h>
 *     static int pin_to_big_cores(void) {           // returns the number of big cores (0: unknown, nothing pinned)
 *         int cap[CPU_SETSIZE], n = 0, max = 0, big = 0;
 *         for (; n < CPU_SETSIZE; n++) {
 *             char path[64];
 *             snprintf(path, sizeof path, "/sys/devices/system/cpu/cpu%d/cpu_capacity", n);
 *             FILE *f = fopen(path, "r");
 *             if (f == NULL) break;
 *             if (fscanf(f, "%d", &cap[n]) != 1) cap[n] = 0;
 *             fclose(f);
 *             if (cap[n] > max) max = cap[n];
 *         }
 *         cpu_set_t set;
 *         CPU_ZERO(&set);
 *         for (int i = 0; i < n; i++) if (max > 0 && cap[i] * 10 >= max * 9) { CPU_SET(i, &set); big++; }
 *         if (big > 0) sched_setaffinity(0, sizeof set, &set);
 *         return big;
 *     }
 *     ...
 *     int big = pin_to_big_cores();               // on the thread that will call tinyasr
 *     tinyasr_set_threads(m, big > 0 ? big : 1);  // then sessions / files as usual, from this thread
 *
 * Apple (iOS, macOS): run the calls on a thread or queue of high QoS (user-initiated or user-interactive), and either
 * tinyasr_set_threads(m, P) with P = sysctlbyname("hw.perflevel0.physicalcpu") (the performance cores), or GCD, whose
 * dispatch_apply_f has exactly the task signature:
 *
 *     #include <dispatch/dispatch.h>
 *     static void gcd_parallel_for(void *user, size_t n, tinyasr_task task, void *ctx) {
 *         dispatch_apply_f(n, DISPATCH_APPLY_AUTO, ctx, task);   // returns when all n have run
 *     }
 *     ...
 *     tinyasr_set_parallel_for(m, gcd_parallel_for, NULL, P);
 *
 * With the built-in threads, one parallel step of the models runs at a time: a session on another thread that reaches
 * a step meanwhile runs that step on its own thread (correct, just not split). */
typedef void (*tinyasr_task)(void *ctx, size_t i);
typedef void (*tinyasr_parallel_for)(void *user, size_t n, tinyasr_task task, void *ctx);
void tinyasr_set_threads(tinyasr_models *m, uint32_t threads);
void tinyasr_set_parallel_for(tinyasr_models *m, tinyasr_parallel_for parallel_for, void *user, uint32_t threads);

/* Live audio. langs: the codes of the languages to recognize in, comma-separated ("en", "en,ru"; NULL or "": all of
 * the model's; codes the model lacks are ignored), e.g. from a language ID the host runs. One fixes the language; with several every full-context pass runs in each of them and
 * the surest wins (that many times the cost). Starts from start_lang (may be NULL: the first).
 * clock: monotonic seconds, or NULL. beam: beam width of the full-context passes (0: the default, 4; 1: greedy,
 * fastest; streaming text is always greedy). push / finish return a JSON array of events:
 *   {"type":"commit","words":[{"text":"Hello,","start":0.52,"end":0.9}, ...]}   final words, appended
 *   {"type":"replace","words":[...]}   at finish when tinypar is set: replaces all committed words of the session with full-context paragraphs
 *   {"type":"partial","open":[...],"tail":[...]}   words not final yet (replace the previous partial); in a pause the
 *                                                  end-of-turn head says the speaker goes on after, the last ends "..."
 *   {"type":"language","lang":"uk"}      several languages: the recognizer switched to this one
 *   {"type":"eou","at":3.1,"p":0.93}   the end-of-turn head at a pause (> 0.5: the sentence ends); also at finish when
 *                                      the last sentence is open: <= 0.5, its last word ends "..." (cut off mid-thought)
 */
/* NULL if m is NULL. */
tinyasr_session *tinyasr_session_new(const tinyasr_models *m, const char *langs, const char *start_lang,
                                     double (*clock)(void), uint32_t beam, int low_cpu);
const char *tinyasr_session_push(tinyasr_session *s, const float *pcm, size_t n);
const char *tinyasr_session_finish(tinyasr_session *s);
const char *tinyasr_session_lang(const tinyasr_session *s); /* the current language's code (valid while the models are loaded) */
/* Context biasing from raw text (any may be NULL/empty): chat/contact title (highest priority), chat description/bio,
 * media caption. Common 1-piece words are filtered out automatically using the model's BPE vocabulary.
 * score <= 0 uses the default (1.5). Passing all NULL/empty clears biasing. */
void tinyasr_session_set_context(tinyasr_session *s, const char *title, const char *description,
                                 const char *caption, float score);
void tinyasr_session_free(tinyasr_session *s);

/* A recorded file, fed in chunks (16 kHz mono float; langs and beam as for sessions): only the full-context pass,
 * piece by piece, with a bounded sliding window (~2-3 MiB RAM even for hour-long recordings).
 * Call tinyasr_file_push with chunks of audio, drain ready pieces with tinyasr_file_next (returns a JSON array of
 * {"text","start","end"} in seconds, or NULL when more audio is needed), then call tinyasr_file_finish and drain
 * tinyasr_file_next until NULL. NULL if m is NULL. */
tinyasr_file *tinyasr_file_new(const tinyasr_models *m, const char *langs, uint32_t beam);
void tinyasr_file_set_context(tinyasr_file *f, const char *title, const char *description,
                              const char *caption, float score);
void tinyasr_file_push(tinyasr_file *f, const float *pcm, size_t n);
void tinyasr_file_finish(tinyasr_file *f);
const char *tinyasr_file_lang(const tinyasr_file *f);
const char *tinyasr_file_next(tinyasr_file *f);
float tinyasr_file_progress(const tinyasr_file *f); /* 0..1 of audio pushed so far; -1 for NULL */
float tinyasr_file_position(const tinyasr_file *f); /* decoded position in seconds; -1 for NULL */
void tinyasr_file_free(tinyasr_file *f);

#ifdef __cplusplus
}
#endif
#endif
