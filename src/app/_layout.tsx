import { Stack } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { useState } from 'react';
import { ScrollView } from 'react-native';
import { chooseAtLaunch, chooseLibrary } from '../config/backup-session';
import { StorageProvider } from '../storage/context';
import { AppScreen, AppText, Button, Card, ScreenHeader, uiStyles } from '../ui/components';

export default function Layout() {
  const [choosing, setChoosing] = useState(chooseAtLaunch);
  function open(choice: 'personal' | 'test') {
    if (chooseLibrary(choice)) setChoosing(false);
  }
  if (choosing) return <AppScreen><ScrollView contentContainerStyle={[uiStyles.content, { gap: 20 }]}>
    <ScreenHeader title="Stowaway" large />
    <AppText>Choose a Library for this session. Close the app completely and reopen it to switch.</AppText>
    <Card>
      <AppText>Your saved books and reading progress are here. Backup controls are off during testing.</AppText>
      <Button label="Open My Library" text="Open My Library" variant="primary" onPress={() => open('personal')} />
    </Card>
    <Card>
      <AppText>Use separate storage to test backups with the Harbor sample. Test progress stays here across launches.</AppText>
      <Button label="Open Test Library" text="Open Test Library" onPress={() => open('test')} />
    </Card>
  </ScrollView></AppScreen>;
  return <StorageProvider><StatusBar style="auto" /><Stack screenOptions={{ headerShown: false }} /></StorageProvider>;
}
