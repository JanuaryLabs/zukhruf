import { Readable } from 'node:stream';

import type { WallClock } from '@zukhruf/async';

import { type BuildContext, buildContextBody } from './build-context.ts';
import { readBuildProgress } from './build-progress.ts';
import { isImageInspect, isImageList, isImagePrune } from './engine-answers.ts';
import type {
  AuthConfig,
  ImageID,
  ImageInspect,
  ImagePruneResponse,
  ImageSummary,
  OCIPlatform,
} from './engine-api.ts';
import { type EngineClient, isSuccess, parseBody } from './engine-client.ts';
import {
  DockerEngineError,
  ImageInUseError,
  ImageNotFoundError,
} from './errors.ts';
import type { Filters, RequestOptions } from './options.ts';
import { readProgress } from './progress.ts';

/**
 * The repository and the tag of a reference. A reference with a digest has no
 * tag, and its repository is the whole reference.
 */
export function splitReference(reference: string): {
  repository: string;
  tag: string | undefined;
} {
  const colon = reference.lastIndexOf(':');
  if (reference.includes('@') || colon <= reference.lastIndexOf('/')) {
    return { repository: reference, tag: undefined };
  }
  return {
    repository: reference.slice(0, colon),
    tag: reference.slice(colon + 1),
  };
}

/**
 * A reference with no tag and no digest pulls each tag of the repository, so
 * the pull names the tag 'latest', as the Docker CLI does.
 */
function pullQuery(reference: string, platform: string | undefined) {
  const bare =
    !reference.includes('@') && splitReference(reference).tag === undefined;
  return { fromImage: reference, tag: bare ? 'latest' : undefined, platform };
}

/** One platform, or from API 1.52 on, more than one. */
export type PlatformOption = OCIPlatform | OCIPlatform[];

/** The images of one engine. Images have no owner, so no handle removes one on disposal. */
export class Images {
  readonly #client: EngineClient;
  /** The clock of the mtime of the files of a build context in memory. */
  readonly #clock: WallClock;

  constructor(client: EngineClient, clock: WallClock) {
    this.#client = client;
    this.#clock = clock;
  }

  /** The platform query of save() and load(): one platform needs API 1.48, more than one needs 1.52. */
  #platforms(
    platform: PlatformOption | undefined,
    call: string,
  ): string[] | undefined {
    if (platform === undefined) return undefined;
    const platforms = Array.isArray(platform) ? platform : [platform];
    if (platforms.length > 1) {
      this.#client.requireApiVersion(
        '1.52',
        `${call} with more than one platform`,
      );
    } else {
      this.#client.requireApiVersion('1.48', `${call} with a platform`);
    }
    return platforms.map((each) => JSON.stringify(each));
  }

  /** undefined for 404. A platform needs API 1.49. */
  async inspect(
    reference: string,
    options: RequestOptions & { platform?: OCIPlatform } = {},
  ): Promise<ImageInspect | undefined> {
    const { platform, signal, ref } = options;
    if (platform !== undefined) {
      this.#client.requireApiVersion(
        '1.49',
        'images.inspect() with a platform',
      );
    }
    const method = 'GET';
    const path = `/images/${encodeURIComponent(reference)}/json`;
    const response = await this.#client.exchange(method, path, {
      query: { platform: platform && JSON.stringify(platform) },
      signal,
      ref,
    });
    if (response.status === 404) return undefined;
    if (!isSuccess(response)) throw this.#client.error(response, method, path);
    return parseBody(response, isImageInspect);
  }

  /** Pulls the image and reads the progress of the engine to its end. */
  async pull(
    reference: string,
    options: RequestOptions & {
      platform?: string;
      auth?: AuthConfig;
    } = {},
  ): Promise<void> {
    const { platform, auth, signal, ref } = options;
    const method = 'POST';
    const path = '/images/create';
    const progress = await this.#client
      .stream(method, path, {
        query: pullQuery(reference, platform),
        // The same X-Registry-Auth encoding is in push(): mirror a fix in both.
        // Moby decodes it with the padded URLEncoding of Go, so the '=' stays.
        headers:
          auth === undefined
            ? undefined
            : {
                'X-Registry-Auth': Buffer.from(JSON.stringify(auth))
                  .toString('base64')
                  .replaceAll('+', '-')
                  .replaceAll('/', '_'),
              },
        signal,
        ref,
      })
      .catch((error: unknown) => {
        if (error instanceof DockerEngineError && error.status === 404) {
          throw new ImageNotFoundError(
            error.message,
            { status: 404, request: { method, path } },
            reference,
            { cause: error },
          );
        }
        throw error;
      });
    await readProgress(progress, { method, path });
  }

  list(
    options: RequestOptions & { all?: boolean; filters?: Filters } = {},
  ): Promise<ImageSummary[]> {
    return this.#client.json('GET', '/images/json', isImageList, {
      query: { all: options.all, filters: options.filters },
      signal: options.signal,
      ref: options.ref,
    });
  }

  /** Gives the image a second name, such as a registry name before a push. target: 'repository:tag'; with no tag, the tag is 'latest', as the Docker CLI does. */
  async tag(
    reference: string,
    target: string,
    options: RequestOptions = {},
  ): Promise<void> {
    const method = 'POST';
    const path = `/images/${encodeURIComponent(reference)}/tag`;
    const { repository, tag = 'latest' } = splitReference(target);
    const response = await this.#client.exchange(method, path, {
      query: { repo: repository, tag },
      signal: options.signal,
      ref: options.ref,
    });
    if (isSuccess(response)) return;
    const error = this.#client.error(response, method, path);
    if (response.status === 404) {
      throw new ImageNotFoundError(error.message, error, reference, {
        cause: error,
      });
    }
    throw error;
  }

  /**
   * Pushes the image and reads the progress of the engine to its end. The
   * engine answers a push of an image that it does not have with 200, and
   * then reports the error in the progress: an inspect of the reference tells
   * a missing image from another error.
   */
  async push(
    reference: string,
    options: RequestOptions & { auth: AuthConfig },
  ): Promise<void> {
    const { auth, signal, ref } = options;
    const { repository, tag = 'latest' } = splitReference(reference);
    const method = 'POST';
    const path = `/images/${encodeURIComponent(repository)}/push`;
    try {
      const progress = await this.#client.stream(method, path, {
        query: { tag },
        // The same X-Registry-Auth encoding is in pull(): mirror a fix in both.
        // Moby decodes it with the padded URLEncoding of Go, so the '=' stays.
        headers: {
          'X-Registry-Auth': Buffer.from(JSON.stringify(auth))
            .toString('base64')
            .replaceAll('+', '-')
            .replaceAll('/', '_'),
        },
        signal,
        ref,
      });
      await readProgress(progress, { method, path });
    } catch (error) {
      if (!(error instanceof DockerEngineError)) throw error;
      const missing =
        error.status === 404 ||
        (error.status === undefined &&
          (await this.inspect(reference, options)) === undefined);
      if (!missing) throw error;
      throw new ImageNotFoundError(error.message, error, reference, {
        cause: error,
      });
    }
  }

  /** A tar archive of the images, as `docker save` writes it. With a platform, only the content of that platform. */
  async save(
    references: string[],
    options: RequestOptions & { platform?: PlatformOption } = {},
  ): Promise<ReadableStream<Uint8Array>> {
    const response = await this.#client.stream('GET', '/images/get', {
      query: {
        names: references,
        platform: this.#platforms(options.platform, 'images.save()'),
      },
      signal: options.signal,
      ref: options.ref,
    });
    return Readable.toWeb(response);
  }

  /** Loads the images of a tar archive and reads the progress of the engine to its end. */
  async load(
    archive: ReadableStream<Uint8Array> | Uint8Array,
    options: RequestOptions & { platform?: PlatformOption } = {},
  ): Promise<void> {
    const method = 'POST';
    const path = '/images/load';
    const progress = await this.#client.stream(method, path, {
      query: { platform: this.#platforms(options.platform, 'images.load()') },
      content: { type: 'application/x-tar', data: archive },
      signal: options.signal,
      ref: options.ref,
    });
    await readProgress(progress, { method, path });
  }

  /**
   * Builds an image with BuildKit and reads the progress of the engine to its
   * end. The build has no BuildKit session, so the caller pulls each base
   * image first: the build uses the image on the engine (ADR 0016). An error
   * in the progress is a BuildFailedError. The signal ends the request, and
   * the engine then cancels the build.
   */
  async build(
    context: BuildContext,
    options: RequestOptions & {
      /** The path of the Dockerfile in the context; 'Dockerfile' by default. */
      dockerfile?: string;
      /** The names of the image, 'name:tag'. */
      t?: string | string[];
      buildargs?: Record<string, string>;
      labels?: Record<string, string>;
      /** 'linux/amd64', as pull() takes it. */
      platform?: string;
      /** The stage of a multi-stage Dockerfile to build. */
      target?: string;
      nocache?: boolean;
    } = {},
  ): Promise<ImageID> {
    const {
      dockerfile = 'Dockerfile',
      t,
      buildargs,
      labels,
      signal,
      ref,
    } = options;
    const method = 'POST';
    const path = '/build';
    // Never `pull`: it makes BuildKit resolve each base from the registry, and
    // not use the image that the caller pulled (ADR 0016, decision 1).
    const progress = await this.#client.stream(method, path, {
      query: {
        version: '2',
        dockerfile,
        t: t === undefined ? undefined : [t].flat(),
        buildargs: buildargs && JSON.stringify(buildargs),
        labels: labels && JSON.stringify(labels),
        platform: options.platform,
        target: options.target,
        nocache: options.nocache,
      },
      content: {
        type: 'application/x-tar',
        data: buildContextBody(context, dockerfile, this.#clock),
      },
      signal,
      ref,
    });
    return readBuildProgress(progress, { method, path });
  }

  /** Resolves for 404. A 409 is an ImageInUseError: a container uses the image, or, by ID, several names refer to it. */
  async remove(
    reference: string,
    options: RequestOptions & { force?: boolean; noprune?: boolean } = {},
  ): Promise<void> {
    const method = 'DELETE';
    const path = `/images/${encodeURIComponent(reference)}`;
    const response = await this.#client.exchange(method, path, {
      query: { force: options.force, noprune: options.noprune },
      signal: options.signal,
      ref: options.ref,
    });
    if (isSuccess(response) || response.status === 404) return;
    const error = this.#client.error(response, method, path);
    if (response.status === 409) {
      throw new ImageInUseError(error.message, error, reference, {
        cause: error,
      });
    }
    throw error;
  }

  /** Deletes the images that no container uses and that `filters` selects. */
  async prune(
    options: RequestOptions & { filters?: Filters } = {},
  ): Promise<ImagePruneResponse> {
    // The engine answers null when it deleted nothing, though its reference says an array (API 1.56).
    const { ImagesDeleted, SpaceReclaimed } = await this.#client.json(
      'POST',
      '/images/prune',
      isImagePrune,
      {
        query: { filters: options.filters },
        signal: options.signal,
        ref: options.ref,
      },
    );
    return { ImagesDeleted: ImagesDeleted ?? [], SpaceReclaimed };
  }
}
