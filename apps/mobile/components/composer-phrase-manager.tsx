import { useLingui } from "@lingui/react/macro";
import { COMPOSER_PHRASE_MAX_LENGTH } from "@rakazo/core";
import { useRef, useState } from "react";
import type { TextInputInstance } from "react-native";
import { Pressable, Text, TextInput, View } from "react-native";
import { useMobileTokens, useResolvedAppearance } from "../lib/native";
import { NativeSymbol } from "./native-symbol";

export function ComposerPhraseManager({
  phrases,
  onChange,
  onClose,
}: {
  phrases: readonly string[];
  onChange: (phrase: string, remove: boolean) => boolean;
  onClose: () => void;
}) {
  const { t } = useLingui();
  const tokens = useMobileTokens();
  const colorScheme = useResolvedAppearance();
  const input = useRef<TextInputInstance>(null);
  const [value, setValue] = useState("");
  const [failed, setFailed] = useState(false);
  const phrase = value.trim();
  const exists = phrases.includes(phrase);

  function change(remove: boolean) {
    if (!onChange(phrase, remove)) {
      setFailed(true);
      return;
    }
    setValue("");
    setFailed(false);
    input.current?.focus();
  }

  return (
    <View style={{ paddingHorizontal: 14, paddingBottom: 8 }}>
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
        <Text accessibilityRole="header" style={{ color: tokens.foreground, fontWeight: "600" }}>
          {t`Saved phrases`}
        </Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t`Close saved phrases`}
          onPress={onClose}
          style={{ minWidth: 44, minHeight: 44, alignItems: "center", justifyContent: "center" }}
        >
          <NativeSymbol ios="xmark" android="close" size={16} color={tokens.mutedForeground} />
        </Pressable>
      </View>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <TextInput
          ref={input}
          testID="saved-phrase-input"
          accessibilityLabel={t`Phrase`}
          placeholder={t`Phrase`}
          placeholderTextColor={tokens.mutedForeground}
          keyboardAppearance={colorScheme}
          maxLength={COMPOSER_PHRASE_MAX_LENGTH}
          returnKeyType="done"
          submitBehavior="submit"
          autoFocus
          value={value}
          onChangeText={(text) => {
            setValue(text);
            setFailed(false);
          }}
          onSubmitEditing={() => {
            if (phrase && !exists) change(false);
          }}
          style={{
            flex: 1,
            minHeight: 44,
            paddingHorizontal: 10,
            borderWidth: 1,
            borderColor: tokens.border,
            borderRadius: 8,
            color: tokens.foreground,
            fontSize: 16,
          }}
        />
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={exists ? t`Remove` : t`Save`}
          disabled={!phrase}
          onPress={() => change(exists)}
          style={{ minHeight: 44, justifyContent: "center", paddingHorizontal: 8 }}
        >
          <Text
            style={{
              color: phrase ? tokens.foreground : tokens.mutedForeground,
              fontWeight: "600",
            }}
          >
            {exists ? t`Remove` : t`Save`}
          </Text>
        </Pressable>
      </View>
      {failed ? (
        <Text accessibilityRole="alert" style={{ color: tokens.destructive }}>
          {t`Could not update saved phrases.`}
        </Text>
      ) : null}
      {phrases.map((saved) => (
        <Pressable
          key={saved}
          accessibilityRole="button"
          accessibilityLabel={saved}
          accessibilityState={{ selected: saved === phrase }}
          onPress={() => {
            setValue(saved);
            setFailed(false);
          }}
          style={{ minHeight: 44, justifyContent: "center" }}
        >
          <Text numberOfLines={1} style={{ color: tokens.foreground }}>
            {saved}
          </Text>
        </Pressable>
      ))}
    </View>
  );
}
