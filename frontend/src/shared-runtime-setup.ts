import { deployment, jsonObject, stringArray } from './contracts';
import { readApi } from './ui';

export async function saveModelSetup(
  body: unknown,
  router: boolean,
  confirm: (copy: string) => Promise<boolean>,
) {
  if (!router) return readApi('/api/deployments', deployment, body);
  const plan = await readApi(
    '/api/shared-model-setups/preview',
    jsonObject,
    body,
  );
  const models = stringArray(plan.models);
  if (
    plan.reload === true &&
    !(await confirm(
      'Add this model to the runtime used by ' +
        models.join(', ') +
        '? Menagerie will wait for active requests to finish, then restart their runtime. Cached context is lost; models load again on request.',
    ))
  )
    return null;
  return readApi('/api/shared-model-setups', deployment, {
    deployment: body,
    reviewed_runtime: plan.token ?? null,
  });
}
