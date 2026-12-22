import { Button, Collapsible, Notice, Stack, Text } from "@earendil-works/elanor-react";
import { defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import {
  ErrorLine,
  RowList,
  SmartToyIcon,
  type ThingSettingsProps,
  thingPage,
  useAction,
  useMessages,
  useMessageText,
} from "@earendil-works/pi-roam/v1/web";
import { ModelsRefreshedRow, ModelsRow } from "@earendil-works/pi-roam/v1/web/providers";
import { entryRenderer } from "@earendil-works/pi-roam/v1/web/transcript";
import { ClaudeModels, NoticeEntry } from "./contract.ts";
import { messages } from "./messages.ts";

const STATUS_READ = ["info"] as const;
const SETTINGS_READ = ["info", "models", "modelsRefreshedAt"] as const;

export default defineFacet((_host, self) => {
  thingPage(self, ClaudeModels, {
    title: messages.message("title"),
    icon: SmartToyIcon,
    views: [],
    configuration: true,
    settings: { component: Settings, read: SETTINGS_READ },
    status: { component: Status, read: STATUS_READ },
  });
  entryRenderer(self, NoticeEntry, ({ entry: { data } }) => (
    <Note level={data.level} text={data.text} details={data.details} />
  ));
  self.contribute(Translations, messages.translations);
});

const SEMANTIC = { info: "information", warning: "warning", error: "negative" } as const;

/** A line of the bridge's, with what more there is to say behind Details. */
function Note({
  level,
  text,
  details,
}: {
  readonly level: keyof typeof SEMANTIC;
  readonly text: string;
  readonly details: readonly string[];
}) {
  const { t } = useMessages(messages);
  return (
    <Notice.Root defaultOpen live={false} semantic={SEMANTIC[level]}>
      <Notice.Icon />
      <Notice.Title>{text}</Notice.Title>
      {details.length > 0 && (
        <Notice.Detail>
          <Collapsible.Root>
            <Collapsible.Trigger render={<Button density="compact" hierarchy="tertiary" />}>
              {t("details")}
            </Collapsible.Trigger>
            <Collapsible.Panel>
              <Stack align="start" gap="xxSmall">
                {details.map((line) => (
                  <Text key={line}>{line}</Text>
                ))}
              </Stack>
            </Collapsible.Panel>
          </Collapsible.Root>
        </Notice.Detail>
      )}
    </Notice.Root>
  );
}

function Status({ held }: ThingSettingsProps<typeof ClaudeModels, typeof STATUS_READ>) {
  const { t } = useMessages(messages);
  return <Text>{t(held.data.info.status === "signedIn" ? "signedIn" : "signedOut")}</Text>;
}

function Settings({
  held,
  readOnly,
}: ThingSettingsProps<typeof ClaudeModels, typeof SETTINGS_READ>) {
  const { info, models, modelsRefreshedAt } = held.data;
  const text = useMessageText();
  const refresh = readOnly ? undefined : held.can.manage?.refreshModels;
  const refreshing = useAction(held.can.manage);
  return (
    <Stack align="stretch" gap="small">
      <RowList>
        <ModelsRow models={models.rows} providerName={info.providerName} />
        <ModelsRefreshedRow
          refresh={
            refresh && {
              run: () => void refreshing.run((ctx) => refresh({}, ctx)),
              pending: refreshing.pending,
            }
          }
          refreshedAt={modelsRefreshedAt}
        />
      </RowList>
      <ErrorLine text={refreshing.error} />
      {info.catalog.kind === "failed" && (
        <Note level="error" text={text(info.catalog.message)} details={[info.catalog.details]} />
      )}
    </Stack>
  );
}
