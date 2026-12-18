#!/usr/bin/env bash
# Resets the live Model Lab to its starting state: Claude Sonnet 4.6, weights 50/25/25, no history (publishes + deploys a new AppConfig version).
set -euo pipefail
export AWS_REGION=us-east-1
cd "$(dirname "$0")/.."
res() { aws cloudformation list-stack-resources --stack-name HookLabInsights --query "StackResourceSummaries[?ResourceType=='$1' $2].PhysicalResourceId" --output text; }
APP=$(res AWS::AppConfig::Application ''); ENV=$(res AWS::AppConfig::Environment ''); PROF=$(res AWS::AppConfig::ConfigurationProfile "&& contains(LogicalResourceId,'Selection')")
STRAT=$(res AWS::AppConfig::DeploymentStrategy '')
aws appconfig create-hosted-configuration-version --application-id "$APP" --configuration-profile-id "$PROF" --content-type application/json \
    --description "reset to starting state" --content fileb://config/model-selection.json /dev/null >/dev/null
V=$(aws appconfig list-hosted-configuration-versions --application-id "$APP" --configuration-profile-id "$PROF" --query 'max_by(Items,&VersionNumber).VersionNumber' --output text)
aws appconfig start-deployment --application-id "$APP" --environment-id "$ENV" --deployment-strategy-id "$STRAT" --configuration-profile-id "$PROF" --configuration-version "$V" --query State --output text
echo "Model Lab reset (version $V): Claude Sonnet 4.6, 50/25/25."
