#!/usr/bin/env bash
# Removes HookLab Insights and its own bootstrap stack. Does not touch HookLab or anything else.
set -euo pipefail
export AWS_REGION=us-east-1
cd "$(dirname "$0")/.."
export HL_POOL_ID=x HL_CLIENT_ID=x HL_CAPTURE_LOGS=x HL_API_LOGS=x HL_ACCESS_LOGS=x HL_PRESIGNUP_LOGS=x   # only needed to synthesize
mkdir -p agent/dist && touch agent/dist/agent.zip   # asset path must exist to synthesize
# Model Lab publishes extra AppConfig hosted versions outside CloudFormation; delete them best-effort first.
APP=$(aws cloudformation list-stack-resources --stack-name HookLabInsights --query "StackResourceSummaries[?ResourceType=='AWS::AppConfig::Application'].PhysicalResourceId" --output text 2>/dev/null || true)
if [ -n "$APP" ] && [ "$APP" != "None" ]; then
  for P in $(aws appconfig list-configuration-profiles --application-id "$APP" --query 'Items[].Id' --output text); do
    for V in $(aws appconfig list-hosted-configuration-versions --application-id "$APP" --configuration-profile-id "$P" --query 'Items[].VersionNumber' --output text); do
      aws appconfig delete-hosted-configuration-version --application-id "$APP" --configuration-profile-id "$P" --version-number "$V" >/dev/null 2>&1 || true
    done
  done
fi
npx cdk destroy --all --force
ACCT=$(aws sts get-caller-identity --query Account --output text)
B="cdk-hlinsights-assets-$ACCT-us-east-1"
if aws s3api head-bucket --bucket "$B" 2>/dev/null; then
  aws s3api delete-objects --bucket "$B" --delete "$(aws s3api list-object-versions --bucket "$B" --output json --query '{Objects: [Versions,DeleteMarkers][][].{Key:Key,VersionId:VersionId}}')" >/dev/null 2>&1 || true
  aws s3 rm "s3://$B" --recursive >/dev/null 2>&1 || true
fi
aws ecr delete-repository --repository-name "cdk-hlinsights-container-assets-$ACCT-us-east-1" --force >/dev/null 2>&1 || true
aws cloudformation delete-stack --stack-name CDKToolkit-hlinsights
aws cloudformation wait stack-delete-complete --stack-name CDKToolkit-hlinsights || true
aws s3api head-bucket --bucket "$B" 2>/dev/null && aws s3 rb "s3://$B" --force || true
echo "HookLab Insights removed."
