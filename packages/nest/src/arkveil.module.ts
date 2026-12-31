import {
  Module,
  Global,
  type NestModule,
  type OnModuleInit,
  type MiddlewareConsumer,
  Logger,
  type Provider,
} from "@nestjs/common";
import { ConfigurableModuleBuilder } from "@nestjs/common";
import { Arkveil, type ArkveilParams } from "arkveil";

export interface ArkveilModuleOptions extends ArkveilParams {}

const { ConfigurableModuleClass, MODULE_OPTIONS_TOKEN } =
  new ConfigurableModuleBuilder<ArkveilModuleOptions>({
    moduleName: "Arkveil",
  })
    .setClassMethodName("forRoot")
    .setFactoryMethodName("create")
    .build();

/** The core's default logger, with the Logger of Nest in place of the console. */
function failuresToNest(): ArkveilModuleOptions["logger"] {
  const logger = new Logger("Arkveil");
  return {
    log() {},
    info() {},
    warn() {},
    error(message, ...args) {
      logger.error(message, ...args);
    },
  };
}

const ArkveilProvider: Provider = {
  provide: Arkveil,
  useFactory: (options: ArkveilModuleOptions) => {
    if (options.logger) return new Arkveil(options);
    // Not a spread: the options can be a class that inherits its extractors.
    return new Arkveil(
      Object.create(options, { logger: { value: failuresToNest() } }),
    );
  },
  inject: [MODULE_OPTIONS_TOKEN],
};

@Global()
@Module({
  providers: [ArkveilProvider],
  exports: [Arkveil],
})
export class ArkveilModule
  extends ConfigurableModuleClass
  implements NestModule, OnModuleInit
{
  private readonly logger = new Logger(ArkveilModule.name);

  onModuleInit() {
    this.logger.log("Arkveil module initialized");
  }

  configure(consumer: MiddlewareConsumer) {}
}
