"""One-command Firebase export classification, with optional bounded API calls."""
import argparse
from dataclasses import asdict
import json
import math
from pathlib import Path
import re
from .core import Segment, detect, probability
from .detectors import make_detector, post_json, InferenceError
from .firebase import convert


def add_context(rows, radius=1):
    """Keep target text/identity unchanged; neighbors exclude the target itself."""
    if type(radius) is not int or not 0 <= radius <= 10:
        raise ValueError("context radius must be an integer from 0 to 10")
    result = []
    for i, row in enumerate(rows):
        neighbors = rows[max(0, i-radius):i] + rows[i+1:i+1+radius]
        context = "\n".join(r["text"] for r in neighbors if r["video_id"] == row["video_id"])
        item = {**row, "context_text": context}
        Segment.from_dict(item)  # Reject oversized context explicitly, never truncate silently.
        result.append(item)
    return result


def group_claims(rows, max_gap=3.0):
    """Conservative sentence-continuation heuristic, not semantic coreference."""
    if not math.isfinite(max_gap) or max_gap < 0:
        raise ValueError("group gap must be finite and nonnegative")
    result = []
    previous = None
    for row in rows:
        group = None
        if row["is_context_worthy"]:
            continuation = (previous is not None and previous["is_context_worthy"]
                and previous["video_id"] == row["video_id"]
                and previous["source_line_index"]+1 == row["source_line_index"]
                and row["start"]-previous["end"] <= max_gap
                and not re.search(r'[.!?][\"\u201d\u2019\')\]]*\s*$', previous["text"]))
            group = previous["claim_group_id"] if continuation else row["segment_id"] + ":claim-v1"
        item = {**row, "claim_group_id": group}
        result.append(item)
        previous = item
    return result


def predict_export(transcript, video_id=None, *, detector_name="rules", threshold=0.5,
                   context_radius=1, batch_size=32, api_url=None, model=None,
                   max_gap=3.0, transport=post_json):
    threshold = probability(threshold)
    if type(batch_size) is not int or not 1 <= batch_size <= 32:
        raise ValueError("batch size must be between 1 and 32")
    if api_url and model:
        raise ValueError("API model is configured on the server; omit --model")
    rows = add_context(convert(transcript, video_id), context_radius)
    detector = None if api_url else make_detector(detector_name, model)
    predictions = []
    for offset in range(0, len(rows), batch_size):
        chunk = rows[offset:offset+batch_size]
        segments = [Segment.from_dict(row) for row in chunk]
        if api_url:
            response = transport(api_url.rstrip("/") + "/v1/claims/detect",
                                 {"segments": [asdict(s) for s in segments],
                                  "detector": detector_name, "threshold": threshold},
                                 90*len(chunk)+30)
            if not isinstance(response, dict) or response.get("schema_version") != "1.0":
                raise ValueError("unexpected API response schema")
            results = response.get("predictions")
            if not isinstance(results, list) or len(results) != len(chunk):
                raise ValueError("API must return exactly one prediction per target")
        else:
            results = [detect(s, detector, threshold) for s in segments]
        for row, segment, prediction in zip(chunk, segments, results):
            if not isinstance(prediction, dict):
                raise ValueError("invalid API prediction")
            for key, value in asdict(segment).items():
                if prediction.get(key) != value:
                    raise ValueError(f"API changed or reordered target field: {key}")
            score = probability(prediction["confidence"])
            if (type(prediction.get("is_context_worthy")) is not bool
                    or prediction["is_context_worthy"] != (score >= threshold)
                    or prediction.get("threshold") != threshold):
                raise ValueError("API returned inconsistent threshold or decision")
            if not all(isinstance(prediction.get(k), str) and prediction[k].strip()
                       for k in ("detector", "reason")):
                raise ValueError("API prediction lacks detector or reason")
            predictions.append({**row, **prediction})
    return group_claims(predictions, max_gap)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("input", type=Path)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--video-id")
    parser.add_argument("--detector", choices=["rules", "ollama"], default="rules")
    parser.add_argument("--threshold", type=float, default=0.5)
    parser.add_argument("--model")
    parser.add_argument("--api-url", help="API base URL, e.g. http://127.0.0.1:8000")
    parser.add_argument("--batch-size", type=int, default=32)
    parser.add_argument("--context-radius", type=int, default=1)
    parser.add_argument("--group-max-gap", type=float, default=3.0)
    args = parser.parse_args()
    try:
        if args.output.exists():
            raise ValueError("output exists; choose a new path")
        result = predict_export(json.loads(args.input.read_text()), args.video_id,
            detector_name=args.detector, threshold=args.threshold, model=args.model,
            api_url=args.api_url, batch_size=args.batch_size, context_radius=args.context_radius,
            max_gap=args.group_max_gap)
        # Complete inference and serialization before creating the output.
        content = "".join(json.dumps(r, ensure_ascii=False, allow_nan=False)+"\n" for r in result)
        args.output.parent.mkdir(parents=True, exist_ok=True)
        with args.output.open("x", encoding="utf-8") as stream:
            stream.write(content)
        print(f"Wrote {len(result)} predictions to {args.output}")
    except (ValueError, TypeError, KeyError, OSError, InferenceError) as exc:
        parser.exit(2, f"error: {exc}\n")


if __name__ == "__main__":
    main()
