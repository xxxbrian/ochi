import {
  describeHeader as sharedDescribeHeader,
  type DescribeHeaderInput,
  type HeaderModel,
  type HeaderState,
} from "../../../shared/conversation/processHeader";
import { t } from "./i18n";

export type { DescribeHeaderInput, HeaderModel, HeaderState };

export function describeHeader(input: DescribeHeaderInput): HeaderModel {
  return sharedDescribeHeader(input, t);
}
