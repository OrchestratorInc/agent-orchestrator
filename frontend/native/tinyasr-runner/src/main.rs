use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
use std::io::{BufRead, Write};
use tinyasr::{DEFAULT_BEAM, Models, Transcription, Word};

fn emit(v: Value) {
    let mut out = std::io::stdout().lock();
    if writeln!(out, "{v}").and_then(|()| out.flush()).is_err() {
        std::process::exit(0);
    }
}

fn error(message: impl std::fmt::Display) {
    emit(json!({"type": "error", "message": message.to_string()}));
}

fn append(text: &mut String, words: Vec<Word>) {
    for w in words {
        if !(w.join || text.is_empty() || text.ends_with('\n') || w.text.starts_with('\n')) {
            text.push(' ');
        }
        text.push_str(&w.text);
    }
}

fn language<'a>(models: &'a Models, tag: &str) -> Result<&'a str, String> {
    let langs = models.langs();
    let base = tag.split(['-', '_']).next().unwrap_or("").to_lowercase();
    if base.is_empty() {
        return langs.first().copied().ok_or_else(|| "The speech model has no languages".into());
    }
    langs
        .iter()
        .copied()
        .find(|l| *l == base)
        .ok_or_else(|| format!("This model does not support {base}; it supports: {}", langs.join(", ")))
}

fn samples(command: &Value) -> Option<Vec<f32>> {
    let bytes = STANDARD.decode(command["audio"].as_str()?).ok()?;
    let x: Vec<f32> = bytes.chunks_exact(4).map(|b| f32::from_le_bytes([b[0], b[1], b[2], b[3]])).collect();
    (bytes.len() % 4 == 0 && x.iter().all(|v| v.is_finite())).then_some(x)
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let [model, vad] = args.as_slice() else {
        eprintln!("usage: ao-tinyasr <model.tzf> <silero_vad.onnx>");
        std::process::exit(2);
    };
    let mut models = Models::load_file(model, vad).unwrap_or_else(|e| {
        eprintln!("The speech model could not be loaded: {e}");
        std::process::exit(1);
    });
    models.set_threads(std::thread::available_parallelism().map_or(1, |n| n.get().min(4)));
    emit(json!({"type": "ready"}));

    let mut current: Option<(Transcription, String)> = None;
    for line in std::io::stdin().lock().lines() {
        let Ok(line) = line else { break };
        let command: Value = serde_json::from_str(&line).unwrap_or(Value::Null);
        match (command["type"].as_str().unwrap_or(""), current.take()) {
            ("start", _) => {
                let started = language(&models, command["language"].as_str().unwrap_or(""))
                    .and_then(|l| Transcription::new(&models, l, DEFAULT_BEAM));
                match started {
                    Ok(t) => {
                        current = Some((t, String::new()));
                        emit(json!({"type": "listening"}));
                    }
                    Err(e) => error(e),
                }
            }
            ("audio", Some((mut t, mut text))) => match samples(&command) {
                Some(x) => {
                    t.push(&x);
                    let before = text.len();
                    while let Some(words) = t.next() {
                        append(&mut text, words);
                    }
                    if text.len() != before {
                        emit(json!({"type": "text", "text": text.trim()}));
                    }
                    current = Some((t, text));
                }
                None => error("Invalid microphone samples"),
            },
            ("stop", Some((mut t, mut text))) => {
                emit(json!({"type": "finishing"}));
                t.finish();
                while let Some(words) = t.next() {
                    append(&mut text, words);
                }
                emit(json!({"type": "end", "text": text.trim()}));
            }
            ("cancel", _) => emit(json!({"type": "cancelled"})),
            _ => error("Invalid dictation command"),
        }
    }
}
