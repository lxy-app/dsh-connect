import { HomeScreen } from '@/features/home/home-screen';
import { NewSessionScreen } from '@/features/session/new-session-screen';

export default function NewSessionRoute() {
  return <HomeScreen><NewSessionScreen /></HomeScreen>;
}
