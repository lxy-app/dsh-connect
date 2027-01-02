import { HomeScreen } from '@/features/home/home-screen';
import { ChatScreen } from '@/features/session/chat-screen';

export default function SessionRoute() {
  return <HomeScreen><ChatScreen /></HomeScreen>;
}
