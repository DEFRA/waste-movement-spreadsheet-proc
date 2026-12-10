#!/bin/bash
set -eu

# Idempotent enough for local restarts: create-queue returns the existing queue,
# and mb is ignored when the bucket is already there.
aws s3 mb s3://spreadsheet-jobs || true
aws sqs create-queue --queue-name spreadsheet-jobs
