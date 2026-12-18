#!/usr/bin/env bash
# Removes everything HookLab created: the app stack AND its dedicated CDK bootstrap stack.
# Does not touch any other stack, bucket or DNS record.
set -euo pipefail
export AWS_REGION=us-east-1
cd "$(dirname "$0")/.."
npx cdk destroy --all --force
ACCT=$(aws sts get-caller-identity --query Account --output text)
B="cdk-hooklab-assets-$ACCT-us-east-1"
if aws s3api head-bucket --bucket "$B" 2>/dev/null; then
  aws s3api delete-objects --bucket "$B" --delete "$(aws s3api list-object-versions --bucket "$B" --output json \
    --query '{Objects: [Versions,DeleteMarkers][][].{Key:Key,VersionId:VersionId}}')" >/dev/null 2>&1 || true
  aws s3 rm "s3://$B" --recursive >/dev/null 2>&1 || true
fi
aws ecr delete-repository --repository-name "cdk-hooklab-container-assets-$ACCT-us-east-1" --force >/dev/null 2>&1 || true
aws cloudformation delete-stack --stack-name CDKToolkit-hooklab
aws cloudformation wait stack-delete-complete --stack-name CDKToolkit-hooklab || true
aws s3api head-bucket --bucket "$B" 2>/dev/null && aws s3 rb "s3://$B" --force || true
echo "HookLab removed."
