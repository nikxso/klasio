import React from 'react';
import { View } from 'react-native';
import { Stack } from 'expo-router';
import { useSession } from '@/hooks/useSession';
import { Colors } from '@/theme/tokens';

export default function StudentStackLayout() {
  const { isAuthenticated, isLoaded } = useSession();

  if (!isLoaded) {
    return <View style={{ flex: 1, backgroundColor: Colors.cream }} />;
  }

  if (!isAuthenticated) {
    return <View style={{ flex: 1, backgroundColor: Colors.cream }} />;
  }

  return (
    <Stack
      screenOptions={{
        headerShown: false,
        animation: 'none',
      }}
    >
      <Stack.Screen name="(tabs)" options={{ headerShown: false, animation: 'none' }} />
      <Stack.Screen name="subject/[id]" options={{ headerShown: false }} />
      <Stack.Screen name="enrollment" options={{ headerShown: false }} />
    </Stack>
  );
}
