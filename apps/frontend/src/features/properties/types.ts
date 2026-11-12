import type { ReactNode } from "react";
import type { FeatureProps } from "../../contracts/application.js";

export interface PropertiesPageProps extends FeatureProps {
  readonly renderMarketing?: () => ReactNode;
  readonly renderCreateProperty?: () => ReactNode;
}
