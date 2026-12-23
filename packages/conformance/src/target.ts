// What a deployment gives the conformance suite: its public edge, the fleets it serves, how it
// shows its operator status, and what the suite may assume of its rate limits. Nothing here names
// a runtime: the suite runs inside workerd and in Node alike.

/** A deployment of Neuron, as the conformance suite sees it. */
export interface ConformanceTarget {
  /**
   * The public edge: everything an internet client can reach. A request the suite sends other than
   * through `limits.withAddress` must reach the edge with no client address, or with the address
   * limits off, so that no limit but the fleet sign-in allowance applies to it.
   */
  fetch(request: Request): Promise<Response>;
  /** A fleet the target serves: the session vectors' fleet, in lowercase. */
  readonly fleet: string;
  /** A second fleet the target serves, other than the vectors': for a hello of the wrong fleet. */
  readonly otherFleet: string;
  /** The version the operator status must give, when the target knows it. */
  readonly version?: string;
  /** Where the operator status is served. */
  readonly operator: OperatorSurface;
  /** What the suite may assume of the address limit; absent skips the rate limit cases. */
  readonly limits?: AddressLimit;
  /**
   * Whether `fetch` reaches the edge over HTTP/1.1 on a socket, where a body is exactly as long as
   * its Content-Length says and what is sent past it is the connection's next request: a body
   * sent longer than it declares is then checked to be read no further than it declares, rather
   * than refused for running past.
   */
  readonly overSocket?: boolean;
}

/**
 * Where the operator status is served: on the edge behind the operator token (Cloudflare), or on a
 * listener of its own that the edge never answers for (the generic binary's loopback listener).
 */
export type OperatorSurface =
  | {
      readonly kind: 'edge';
      /** The operator token the target is configured with: test-only, never a deployment's. */
      readonly token: string;
    }
  | {
      readonly kind: 'separate';
      /**
       * Any operator credential the target is configured with, which the edge must answer as it
       * answers anything else on the status's path.
       */
      readonly token?: string;
      /** The status, asked of the listener that serves it, as its operator would ask. */
      status(): Promise<Response>;
    };

/** The address limit, as far as the suite may rely on it. */
export interface AddressLimit {
  /**
   * How many requests from one address, sent at once, the target is sure to refuse at least one
   * of. An approximate limit gives a bound well past its allowance.
   */
  readonly addressBurst: number;
  /** `request` as the target would receive it from `address`. */
  withAddress(request: Request, address: string): Request;
}
