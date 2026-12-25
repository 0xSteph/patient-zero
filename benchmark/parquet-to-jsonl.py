"""Copy some columns of a Parquet file to JSON lines: parquet-to-jsonl.py IN OUT COLUMN..."""

import json
import sys

import pyarrow.parquet as parquet

source, target, *columns = sys.argv[1:]
try:
    with open(target, "x", encoding="ascii", newline="\n") as out:
        for batch in parquet.ParquetFile(source).iter_batches(batch_size=256, columns=columns):
            for row in batch.to_pylist():
                # A missing column is silently left out by pyarrow, and would look like missing text later.
                out.write(json.dumps({name: row[name] for name in columns}) + "\n")
except Exception as error:
    # The message could quote a sample, and samples must not reach the logs.
    sys.exit(f"parquet-to-jsonl: {type(error).__name__}")
