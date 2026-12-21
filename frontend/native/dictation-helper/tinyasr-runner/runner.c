/*
 * ao-tinyasr: the separate TinyASR runner Orchestrator's dictation helper
 * drives for TinyASR models. It is NOT part of the shipped Orchestrator
 * binaries: you build it yourself against your own build of libtinyasr
 * (GPL-3.0, upstream dkaraush/tinyasr) and install the resulting program
 * where Orchestrator looks for it (see README.md in this directory).
 * Orchestrator itself stays Apache-2.0 and contains no TinyASR code.
 *
 * Protocol (the helper's side is in ../main.swift):
 *   argv: ao-tinyasr <packDir> [--check]
 *   stdout, one JSON line each:
 *     {"type":"ready"}            after the model loads
 *     {"type":"error","message":…}  on failure (then exit 1)
 *     [ … ]                       libtinyasr's own event array, forwarded
 *                                 verbatim for every pushed audio chunk and
 *                                 once more for the finish events at EOF
 *   stdin: 16 kHz mono Int16 little-endian PCM until EOF.
 * With --check it loads the model, prints ready and exits.
 */
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

#include "tinyasr.h"

static int file_exists(const char *path) {
	struct stat st;
	return stat(path, &st) == 0;
}

static void print_error(const char *message) {
	fputs("{\"type\":\"error\",\"message\":\"", stdout);
	for (const char *p = message; *p; p++) {
		if (*p == '"' || *p == '\\') {
			fputc('\\', stdout);
			fputc(*p, stdout);
		} else if ((unsigned char)*p < 0x20) {
			fprintf(stdout, "\\u%04x", (unsigned char)*p);
		} else {
			fputc(*p, stdout);
		}
	}
	fputs("\"}\n", stdout);
	fflush(stdout);
}

static void print_line(const char *json) {
	fputs(json, stdout);
	fputc('\n', stdout);
	fflush(stdout);
}

int main(int argc, char **argv) {
	if (argc < 2) {
		print_error("usage: ao-tinyasr <packDir> [--check]");
		return 1;
	}
	const char *pack_dir = argv[1];
	int check = 0;
	for (int i = 2; i < argc; i++) {
		if (strcmp(argv[i], "--check") == 0) check = 1;
	}

	char model_path[4096], vad_path[4096], para_path[4096];
	snprintf(model_path, sizeof(model_path), "%s/model.tzf", pack_dir);
	snprintf(vad_path, sizeof(vad_path), "%s/../silero_vad.onnx", pack_dir);
	snprintf(para_path, sizeof(para_path), "%s/../tinypar.tpar", pack_dir);

	char err[512] = {0};
	tinyasr_models *models = tinyasr_load_file(model_path, vad_path, err, sizeof(err));
	if (!models) {
		char message[640];
		snprintf(message, sizeof(message), "TinyASR model failed to load: %s",
			 err[0] ? err : "unknown error");
		print_error(message);
		return 1;
	}
	{
		long cores = sysconf(_SC_NPROCESSORS_ONLN);
		if (cores > 1) tinyasr_set_threads(models, cores > 4 ? 4 : (uint32_t)cores);
	}
	if (file_exists(para_path)) {
		char para_err[512] = {0};
		/* Paragraphing is optional; a failure just disables it. */
		tinyasr_set_para_file(models, para_path, para_err, sizeof(para_err));
	}

	tinyasr_session *session = NULL;
	if (!check) {
		session = tinyasr_session_new(models, NULL, NULL, NULL, 4, 0);
		if (!session) {
			print_error("TinyASR could not start a recognition session.");
			tinyasr_free(models);
			return 1;
		}
	}

	uint32_t chunk_ms = tinyasr_chunk_ms(models);
	size_t chunk_samples = chunk_ms ? (size_t)chunk_ms * 16 : 640;
	int16_t *pcm = NULL;
	float *samples = NULL;
	if (!check) {
		pcm = malloc(chunk_samples * sizeof(int16_t));
		samples = malloc(chunk_samples * sizeof(float));
		if (!pcm || !samples) {
			print_error("TinyASR runner out of memory.");
			free(pcm);
			free(samples);
			tinyasr_session_free(session);
			tinyasr_free(models);
			return 1;
		}
	}

	/* Ready means fully usable, session and buffers included: the helper
	 * starts the microphone only after this line, and must never see an
	 * error after it. */
	print_line("{\"type\":\"ready\"}");
	if (check) {
		tinyasr_free(models);
		return 0;
	}

	for (;;) {
		size_t got = fread(pcm, sizeof(int16_t), chunk_samples, stdin);
		if (got == 0) break;
		for (size_t i = 0; i < got; i++) samples[i] = (float)pcm[i] / 32768.0f;
		const char *json = tinyasr_session_push(session, samples, got);
		if (json) print_line(json);
		if (got < chunk_samples) break;
	}
	free(pcm);
	free(samples);

	const char *json = tinyasr_session_finish(session);
	if (json) print_line(json);
	tinyasr_session_free(session);
	tinyasr_free(models);
	return 0;
}
