import { Image } from 'react-native';

import { modelBrand } from '../lib/model-brand';
import type { MobileModelSelection } from '../types/mobile';

const icons = {
  deepseek: require('../assets/model-icons/deepseek.png'),
  kimi: require('../assets/model-icons/kimi.png'),
  claude: require('../assets/model-icons/claude.png'),
  gemini: require('../assets/model-icons/gemini.png'),
  openai: require('../assets/model-icons/openai.png'),
  qwen: require('../assets/model-icons/qwen.png'),
  cube: require('../assets/model-icons/cube.png'),
};

export function ModelIcon({ selection, name, color }: {
  selection?: MobileModelSelection;
  name?: string;
  color: string;
}) {
  return (
    <Image
      accessible={false}
      source={icons[modelBrand(selection, name)]}
      resizeMode="contain"
      tintColor={color}
      style={{ width: 22, height: 22 }}
    />
  );
}
