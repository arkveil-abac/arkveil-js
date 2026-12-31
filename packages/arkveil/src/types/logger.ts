export interface Logger {
  log(message: string, ...args: any[]): void;
  info(message: string, ...args: any[]): void;
  warn(message: string, ...args: any[]): void;
  error(message: string, ...args: any[]): void;
}

/**
 * The logger of a client that was given none. It writes failures to the
 * console, so that a wrong key or an unreachable server has a line, and
 * nothing else. Of an error it writes the stack only: an error of an HTTP
 * client carries the headers of its request.
 */
export const FAILURES_TO_CONSOLE: Logger = {
  log() {},
  info() {},
  warn() {},
  error(message, ...args) {
    console.error(
      message,
      ...args.map((arg) => (arg instanceof Error ? arg.stack : arg)),
    );
  },
};
