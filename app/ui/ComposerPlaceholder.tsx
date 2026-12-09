import { Text, View, platform, token, type JSX } from "nsh";

/**
 * NSH 0.8.1 on iOS shows no ink for a multiline input's own placeholder on a freshly mounted
 * empty draft, so the composers draw it themselves there and leave the native one empty.
 * Remove once the host paints it at first paint.
 */
export const drawsComposerPlaceholder = () => platform.os === "ios";

/** The composer input with its iOS placeholder over it: no touches, no accessibility node. */
export function ComposerPlaceholder(props: {
  text: string;
  empty: boolean;
  /** The input's left and right margin. */
  inset: number;
  children: JSX.Element;
}) {
  // The platform is fixed for the run: elsewhere the input keeps its place in the tree.
  if (!drawsComposerPlaceholder()) return <>{props.children}</>;
  return (
    <View class="relative self-stretch">
      {props.children}
      <If when={props.empty}>
        <View
          class="absolute top-0"
          style={{ left: props.inset, right: props.inset, pointerEvents: "none" }}
          accessibilityElementsHidden
        >
          <Text style={{ fontSize: 16, color: token("subtle"), numberOfLines: 1 }}>{props.text}</Text>
        </View>
      </If>
    </View>
  );
}
