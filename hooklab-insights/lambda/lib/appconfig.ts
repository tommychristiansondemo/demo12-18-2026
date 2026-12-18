import { AppConfigDataClient, StartConfigurationSessionCommand, GetLatestConfigurationCommand } from '@aws-sdk/client-appconfigdata';

const client = new AppConfigDataClient({});
const IDS: Record<string, string> = { 'model-catalog': process.env.PROFILE_CATALOG_ID!, 'model-selection': process.env.PROFILE_SELECTION_ID! };
const cache: Record<string, { at: number; doc: any }> = {};

/** The deployed AppConfig document (what the live application is actually using). 10 s cache. */
export async function getConfig(profile: 'model-catalog' | 'model-selection', maxAgeMs = 10000): Promise<any> {
  const c = cache[profile];
  if (c && Date.now() - c.at < maxAgeMs) return c.doc;
  const s = await client.send(new StartConfigurationSessionCommand({ ApplicationIdentifier: process.env.APPCONFIG_APP_ID!, EnvironmentIdentifier: process.env.APPCONFIG_ENV_ID!, ConfigurationProfileIdentifier: IDS[profile], RequiredMinimumPollIntervalInSeconds: 15 }));
  const r = await client.send(new GetLatestConfigurationCommand({ ConfigurationToken: s.InitialConfigurationToken }));
  const doc = JSON.parse(Buffer.from(r.Configuration ?? []).toString('utf8'));
  cache[profile] = { at: Date.now(), doc };
  return doc;
}
