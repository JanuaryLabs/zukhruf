/** The provider and the model id that name a model. */
type Named = { readonly provider: string; readonly modelId: string };

/** The members of every middleware that name the wrapped model. */
type Renaming<Model> = {
  readonly specificationVersion: 'v4';
  overrideProvider?: (options: { model: Model }) => string;
  overrideModelId?: (options: { model: Model }) => string;
};

/** The options of each wrap of this package. */
export type WrapOptions<Model, Middleware> = {
  readonly model: Model;
  readonly middleware: Middleware | readonly Middleware[];
  readonly modelId?: string;
  readonly providerId?: string;
};

/**
 * Wraps a model with middleware as `wrapEmbeddingModel` of ai does: the first
 * middleware transforms the params first, the last one sits next to the
 * model, and `modelId` and `providerId` win over the overrides of each
 * middleware (`doWrap` of ai 7.1.3, `dist/index.js:14558-14607`). `layer`
 * makes one wrapped model of the model inside it and one middleware.
 */
export function wrapModel<
  Model extends Named,
  Middleware extends Renaming<Model>,
>(
  { model, middleware, modelId, providerId }: WrapOptions<Model, Middleware>,
  layer: (
    inner: Model,
    middleware: Middleware,
    name: { readonly specificationVersion: 'v4' } & Named,
  ) => Model,
): Model {
  const none: readonly Middleware[] = [];
  return none
    .concat(middleware)
    .toReversed()
    .reduce<Model>(
      (inner, layerMiddleware) =>
        layer(inner, layerMiddleware, {
          specificationVersion: 'v4',
          provider:
            providerId ??
            layerMiddleware.overrideProvider?.({ model: inner }) ??
            inner.provider,
          modelId:
            modelId ??
            layerMiddleware.overrideModelId?.({ model: inner }) ??
            inner.modelId,
        }),
      model,
    );
}
