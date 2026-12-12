import { useId, useState } from 'react';
import { Code2, Plug } from 'lucide-react';
import { CodeBlock } from '@/components/ui/code-block';
import { Button } from '@/components/ui/button';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import { ChoicePicker, PickerOption } from '@/components/choice-picker';
import { clientModelId } from './deployment-presentation';
import { Field, FieldLabel } from '@/components/ui/field';
import { backup } from './contracts';
import type { Deployment } from './types';
import { CopyButton, message, readApi } from './ui';

export function Connections({
  endpoint,
  deployments,
  modelAlias,
}: {
  endpoint: string;
  deployments: Deployment[];
  modelAlias?: string;
}) {
  const modelInput = useId();
  const available = deployments.filter((d) => d.lifecycle?.serving);
  const [chosen, setChosen] = useState(modelAlias);
  const ids = available.map(clientModelId);
  const alias =
    chosen === undefined ? ids[0] || '' : ids.includes(chosen) ? chosen : '';
  const request = [
    `curl ${endpoint}/chat/completions`,
    "  -H 'Content-Type: application/json'",
    `  -d '${JSON.stringify({ model: alias, messages: [{ role: 'user', content: 'Hello' }], stream: true })}'`,
  ].join(' \\\n');

  return (
    <div className="flex min-w-0 flex-col gap-5 pb-6">
      <p className="max-w-2xl text-sm text-muted-foreground">
        Use your models in another app. Copy the API details for manual setup,
        or use an integration to discover your models automatically.
      </p>
      <div className="grid min-w-0 items-start gap-5 xl:grid-cols-[minmax(0,1.1fr)_minmax(0,1fr)]">
        <Card className="min-w-0">
          <CardHeader>
            <Code2 aria-hidden className="mb-2 size-5 text-primary" />
            <CardTitle className="text-lg">Direct API</CardTitle>
            <CardDescription className="text-sm">
              For scripts and apps with a custom OpenAI-compatible endpoint.
            </CardDescription>
          </CardHeader>
          <CardContent className="flex min-w-0 flex-col gap-4">
            <div className="endpoint-field mb-0">
              <span>Base URL</span>
              <code>{endpoint || 'Loading…'}</code>
              {endpoint && (
                <CopyButton value={endpoint} label="Copy base URL" />
              )}
            </div>
            {available.length > 0 ? (
              <Field>
                <FieldLabel htmlFor={modelInput}>Model ID</FieldLabel>
                <div className="copy-value">
                  <ChoicePicker
                    label="Model ID"
                    id={modelInput}
                    value={alias}
                    onValueChange={(pickedValue) => setChosen(pickedValue)}
                  >
                    <PickerOption value="" disabled>
                      Select a model
                    </PickerOption>
                    {available.map((d) => (
                      <PickerOption key={d.id} value={clientModelId(d)}>
                        {clientModelId(d)}
                      </PickerOption>
                    ))}
                  </ChoicePicker>
                  {alias && <CopyButton value={alias} label="Copy model ID" />}
                </div>
              </Field>
            ) : (
              <p className="text-muted-foreground">
                No models are available to clients yet.{' '}
                <a className="underline" href="#/deployments">
                  Go to deployments
                </a>
              </p>
            )}
            {chosen && !alias && (
              <p role="status" className="text-muted-foreground">
                The requested model ID is no longer available.
              </p>
            )}
            <p className="text-muted-foreground">
              The endpoint is local to the machine running Menagerie. The
              dashboard address is not an inference endpoint.
            </p>
            {endpoint && alias && (
              <details className="min-w-0 border-t pt-3">
                <summary className="cursor-pointer font-medium">
                  Example request
                </summary>
                <CodeBlock
                  className="mt-2"
                  title="Shell"
                  language="bash"
                  text={request}
                  copyLabel="Copy example request"
                  defaultWrap
                />
              </details>
            )}
          </CardContent>
        </Card>
        <Card className="min-w-0">
          <CardHeader>
            <Plug aria-hidden className="mb-2 size-5 text-primary" />
            <CardTitle className="text-lg">Harness integrations</CardTitle>
            <CardDescription className="text-sm">
              Set up a harness once so it can find models as you add or change
              them.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <OpenCodeIntegration endpoint={endpoint} />
          </CardContent>
        </Card>
      </div>
    </div>
  );
}

function OpenCodeIntegration({ endpoint }: { endpoint: string }) {
  const [exporting, setExporting] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const pluginCommand = endpoint
    ? `menagerie plugin install --gateway-port ${new URL(endpoint).port || '80'}`
    : '';
  return (
    <section
      className="flex min-w-0 flex-col gap-3 rounded-lg border p-4"
      aria-labelledby="opencode-heading"
    >
      <div>
        <h3 id="opencode-heading" className="text-base font-semibold">
          OpenCode
        </h3>
        <p className="text-muted-foreground">
          The bundled plugin discovers your deployments and their capabilities.
          It doesn’t change your default model.
        </p>
      </div>
      <details className="min-w-0">
        <summary className="cursor-pointer font-medium">
          Set up discovery
        </summary>
        <ol className="mt-3 list-decimal space-y-2 pl-4">
          <li>
            On the machine running the OpenCode server, install the plugin:
            {pluginCommand && (
              <CodeBlock
                className="mt-2"
                title="Shell"
                language="bash"
                text={pluginCommand}
                copyLabel="Copy plugin install command"
                defaultWrap
              />
            )}
            <p className="mt-1 text-muted-foreground">
              Using a source checkout? Run <code>.venv/bin/menagerie</code>{' '}
              instead.
            </p>
          </li>
          <li>
            Restart the OpenCode server, then reconnect OpenChamber if you use
            it.
          </li>
          <li>Select a model from the Menagerie provider in OpenCode.</li>
        </ol>
      </details>
      <details className="min-w-0 border-t pt-3">
        <summary className="cursor-pointer font-medium">
          Use static configuration instead
        </summary>
        <p className="my-2 text-muted-foreground">
          Export a provider fragment to merge into OpenCode yourself. It won’t
          update when your models change. Use it instead of discovery, not
          alongside it.
        </p>
        <Button
          variant="outline"
          type="button"
          disabled={exporting}
          onClick={async () => {
            setExporting(true);
            setError('');
            setNotice('');
            try {
              const result = await readApi(
                '/api/integration/opencode/export',
                backup,
                {},
              );
              setNotice('Saved to ' + result.path);
            } catch (e) {
              setError(message(e));
            } finally {
              setExporting(false);
            }
          }}
        >
          {exporting ? 'Exporting…' : 'Export configuration'}
        </Button>
        {notice && (
          <p role="status" className="mt-2 break-all text-muted-foreground">
            {notice}
          </p>
        )}
        {error && (
          <p role="alert" className="mt-2 error-text">
            {error}
          </p>
        )}
      </details>
    </section>
  );
}
